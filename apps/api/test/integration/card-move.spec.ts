import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  boardEventEnvelope,
  ErrorCode,
  needsRebalance,
  rebalance,
  type BoardRole,
  type BoardSnapshot,
} from '@kora/shared';
import type { Queue } from 'bullmq';
import type { Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MAINTENANCE_QUEUE } from '../../src/infra/maintenance/maintenance.processor';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import { POSITION_ORDER } from '../../src/modules/boards/board-dto';
import { BoardMembersController } from '../../src/modules/boards/board-members.controller';
import { BoardTxService } from '../../src/modules/boards/board-tx.service';
import { BoardsController } from '../../src/modules/boards/boards.controller';
import { CardMoveService } from '../../src/modules/cards/card-move.service';
import { CardsController } from '../../src/modules/cards/cards.controller';
import {
  ColumnRebalanceProcessor,
  REBALANCE_COLUMN_JOB,
  rebalanceJobId,
} from '../../src/modules/cards/rebalance.processor';
import { ColumnsController } from '../../src/modules/columns/columns.controller';
import {
  addBoardMember,
  addMember,
  createBoard,
  createCard,
  createColumn,
  createUser,
  createWorkspace,
} from '../setup/factories';
import { agentFor, closeHarness, createTestApp, getPrisma, resetDb } from '../setup/test-app';

const API = '/api/v1';

let app: NestExpressApplication;
let prisma: PrismaService;

beforeAll(async () => {
  app = await createTestApp();
  prisma = await getPrisma();
});
beforeEach(resetDb);
afterAll(closeHarness);

/**
 * A board in a fresh workspace, created and administered by `admin` (so every row starts with
 * `updatedById = admin`), and `user`, another workspace Member with `role` on it.
 */
async function onBoard(role: BoardRole = 'MEMBER') {
  const admin = await createUser();
  const wid = (await createWorkspace({ createdById: admin.id })).id;
  await addMember(wid, admin.id, 'MEMBER');
  const board = await createBoard({ workspaceId: wid, createdById: admin.id });
  await addBoardMember(board.id, admin.id, 'ADMIN');
  const user = await createUser();
  await addMember(wid, user.id, 'MEMBER');
  await addBoardMember(board.id, user.id, role);
  return { board, wid, admin, user, agent: await agentFor(user) };
}

const versionOf = async (boardId: string) =>
  (await prisma.client.board.findUniqueOrThrow({ where: { id: boardId } })).version;

const activityOf = (boardId: string) =>
  prisma.client.activityEvent.findMany({ where: { boardId }, orderBy: { id: 'asc' } });

const eventsOf = async (boardId: string) =>
  (await prisma.client.outboxEvent.findMany({ where: { boardId }, orderBy: { id: 'asc' } })).map(
    (e) => boardEventEnvelope.parse(e.payload),
  );

const cardsIn = (columnId: string) =>
  prisma.client.card.findMany({ where: { columnId, archivedAt: null }, orderBy: POSITION_ORDER });

const titlesIn = async (columnId: string) => (await cardsIn(columnId)).map((c) => c.title);

const cardRow = (id: string) => prisma.client.card.findUniqueOrThrow({ where: { id } });

const validation = (fieldErrors: Record<string, string[]>) => ({
  error: {
    code: ErrorCode.VALIDATION,
    message: expect.any(String) as unknown,
    details: expect.objectContaining({ fieldErrors }) as unknown,
  },
});

describe('POST /cards/:id/move', () => {
  it('moves within a column and across columns and persists the position order', async () => {
    const { board, user, agent } = await onBoard();
    const todo = await createColumn(board.id, { name: 'Todo' });
    const doing = await createColumn(board.id, { name: 'Doing', category: 'IN_PROGRESS' });
    const a = await createCard(todo.id, { title: 'A' });
    const b = await createCard(todo.id, { title: 'B' });
    const c = await createCard(todo.id, { title: 'C' });
    const d = await createCard(doing.id, { title: 'D' });

    const within = await agent
      .post(`${API}/cards/${c.id}/move`)
      .send({ toColumnId: todo.id, afterCardId: a.id });
    expect(within.status, JSON.stringify(within.body)).toBe(200);
    expect(within.body).toEqual({ position: expect.any(String), boardVersion: '1' });
    expect(await titlesIn(todo.id)).toEqual(['A', 'C', 'B']);
    expect(await cardRow(c.id)).toMatchObject({
      columnId: todo.id,
      position: within.body.position,
      updatedById: user.id,
    });

    await agent
      .post(`${API}/cards/${a.id}/move`)
      .send({ toColumnId: doing.id, beforeCardId: d.id })
      .expect(200);
    expect(await titlesIn(todo.id)).toEqual(['C', 'B']);
    expect(await titlesIn(doing.id)).toEqual(['A', 'D']);

    await agent
      .post(`${API}/cards/${b.id}/move`)
      .send({ toColumnId: doing.id, afterCardId: a.id, beforeCardId: d.id })
      .expect(200);
    const last = await agent.post(`${API}/cards/${c.id}/move`).send({ toColumnId: doing.id });
    expect(last.body).toEqual({ position: expect.any(String), boardVersion: '4' });
    expect(await titlesIn(todo.id)).toEqual([]);
    expect(await titlesIn(doing.id)).toEqual(['A', 'B', 'D', 'C']);

    const activity = await activityOf(board.id);
    expect(activity.map((e) => [e.type, e.cardId, e.actorId, e.boardVersion])).toEqual([
      ['card.moved', c.id, user.id, 1n],
      ['card.moved', a.id, user.id, 2n],
      ['card.moved', b.id, user.id, 3n],
      ['card.moved', c.id, user.id, 4n],
    ]);
    expect(activity[0]?.data).toEqual({
      number: c.number,
      title: 'C',
      fromColumnId: todo.id,
      toColumnId: todo.id,
      position: within.body.position,
    });
    expect(activity[3]?.data).toMatchObject({ fromColumnId: todo.id, toColumnId: doing.id });
    const events = await eventsOf(board.id);
    expect(events.map((e) => e.type)).toEqual(Array(4).fill('card.moved'));
    expect(events[3]).toMatchObject({
      boardVersion: '4',
      actorId: user.id,
      payload: {
        cardId: c.id,
        fromColumnId: todo.id,
        toColumnId: doing.id,
        position: last.body.position,
        completedAt: null,
      },
    });
  });

  it('answers 422 for an afterCardId or beforeCardId outside the target column (or archived, unknown, the card itself)', async () => {
    const { board, agent } = await onBoard();
    const todo = await createColumn(board.id);
    const done = await createColumn(board.id, { category: 'DONE' });
    const card = await createCard(todo.id);
    const sibling = await createCard(todo.id);
    const gone = await createCard(done.id, { archivedAt: new Date() });
    await createCard(done.id);

    for (const field of ['afterCardId', 'beforeCardId']) {
      for (const id of [sibling.id, gone.id, randomUUID(), card.id]) {
        const res = await agent
          .post(`${API}/cards/${card.id}/move`)
          .send({ toColumnId: done.id, [field]: id });
        expect(res.status).toBe(422);
        expect(res.body).toEqual(validation({ [field]: ['NOT_FOUND'] }));
      }
    }
    expect(await versionOf(board.id)).toBe(0n);
    expect((await cardRow(card.id)).columnId).toBe(todo.id);
  });

  it('answers 422 for a target column of another board, 409 for an archived target column or card', async () => {
    const { board, agent } = await onBoard();
    const todo = await createColumn(board.id);
    const archivedColumn = await createColumn(board.id, { archivedAt: new Date() });
    const elsewhere = await createColumn((await createBoard()).id);
    const card = await createCard(todo.id);
    const archivedCard = await createCard(todo.id, { archivedAt: new Date() });

    for (const toColumnId of [elsewhere.id, randomUUID()]) {
      const res = await agent.post(`${API}/cards/${card.id}/move`).send({ toColumnId });
      expect(res.status).toBe(422);
      expect(res.body).toEqual(validation({ toColumnId: ['NOT_FOUND'] }));
    }
    const intoArchived = await agent
      .post(`${API}/cards/${card.id}/move`)
      .send({ toColumnId: archivedColumn.id });
    expect(intoArchived.status).toBe(409);
    expect(intoArchived.body.error.code).toBe(ErrorCode.CONFLICT);
    expect(
      (await agent.post(`${API}/cards/${archivedCard.id}/move`).send({ toColumnId: todo.id }))
        .status,
    ).toBe(409);
    expect(await versionOf(board.id)).toBe(0n);
  });

  it('places the card right after afterCardId when the neighbours are no longer adjacent, and orders past equal keys', async () => {
    const { board, agent } = await onBoard();
    const todo = await createColumn(board.id);
    const other = await createColumn(board.id);
    const a = await createCard(todo.id, { title: 'A', position: 'a1' });
    const b = await createCard(todo.id, { title: 'B', position: 'a2' });
    const c = await createCard(todo.id, { title: 'C', position: 'a3' });
    const x = await createCard(other.id, { title: 'X' });
    const y = await createCard(other.id, { title: 'Y' });

    // A stale client: B was inserted between its neighbours meanwhile.
    await agent
      .post(`${API}/cards/${x.id}/move`)
      .send({ toColumnId: todo.id, afterCardId: a.id, beforeCardId: c.id })
      .expect(200);
    expect(await titlesIn(todo.id)).toEqual(['A', 'X', 'B', 'C']);
    // Inverted neighbours.
    await agent
      .post(`${API}/cards/${y.id}/move`)
      .send({ toColumnId: todo.id, afterCardId: c.id, beforeCardId: a.id })
      .expect(200);
    expect(await titlesIn(todo.id)).toEqual(['A', 'X', 'B', 'C', 'Y']);

    // Two cards with one key (ordered by id): no key fits between them, so after both.
    const dupColumn = await createColumn(board.id);
    const [p, q] = [
      await createCard(dupColumn.id, { title: 'P', position: 'a5' }),
      await createCard(dupColumn.id, { title: 'Q', position: 'a5' }),
    ].sort((m, n) => (m.id < n.id ? -1 : 1));
    await createCard(dupColumn.id, { title: 'R', position: 'a6' });
    await agent
      .post(`${API}/cards/${b.id}/move`)
      .send({ toColumnId: dupColumn.id, afterCardId: p!.id, beforeCardId: q!.id })
      .expect(200);
    expect(await titlesIn(dupColumn.id)).toEqual([p!.title, q!.title, 'B', 'R']);
  });

  it('sets completedAt on entering a DONE column, keeps it within DONE and clears it on leaving', async () => {
    const { board, agent } = await onBoard();
    const todo = await createColumn(board.id);
    const done = await createColumn(board.id, { category: 'DONE' });
    const shipped = await createColumn(board.id, { category: 'DONE' });
    const card = await createCard(todo.id);

    const before = Date.now();
    await agent.post(`${API}/cards/${card.id}/move`).send({ toColumnId: done.id }).expect(200);
    const completedAt = (await cardRow(card.id)).completedAt;
    expect(completedAt).not.toBeNull();
    expect(completedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(completedAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1000);

    await agent.post(`${API}/cards/${card.id}/move`).send({ toColumnId: shipped.id }).expect(200);
    expect((await cardRow(card.id)).completedAt).toEqual(completedAt);

    await agent.post(`${API}/cards/${card.id}/move`).send({ toColumnId: todo.id }).expect(200);
    expect((await cardRow(card.id)).completedAt).toBeNull();

    const events = await eventsOf(board.id);
    expect(events.map((e) => (e.payload as { completedAt: unknown }).completedAt)).toEqual([
      completedAt!.toISOString(),
      completedAt!.toISOString(),
      null,
    ]);
  });

  it('increases Board.version by exactly 1 per move', async () => {
    const { board, agent } = await onBoard();
    const todo = await createColumn(board.id);
    const card = await createCard(todo.id);
    for (const expected of [1n, 2n, 3n]) {
      const res = await agent
        .post(`${API}/cards/${card.id}/move`)
        .send({ toColumnId: todo.id })
        .expect(200);
      expect(res.body.boardVersion).toBe(expected.toString());
      expect(await versionOf(board.id)).toBe(expected);
    }
    expect((await activityOf(board.id)).map((e) => e.boardVersion)).toEqual([1n, 2n, 3n]);
  });

  it('writes the ActivityEvent and the OutboxEvent in the move transaction: a failure leaves neither', async () => {
    const { board, user, agent } = await onBoard();
    const todo = await createColumn(board.id);
    const done = await createColumn(board.id, { category: 'DONE' });
    const card = await createCard(todo.id);
    // The outbox insert (after the move, the bump and the activity) fails.
    await prisma.client.$executeRawUnsafe(`
      CREATE FUNCTION test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'outbox down'; END $$`);
    await prisma.client.$executeRawUnsafe(`
      CREATE TRIGGER test_fail_outbox BEFORE INSERT ON "OutboxEvent"
      FOR EACH ROW EXECUTE FUNCTION test_fail_outbox()`);
    try {
      // Through the service: over HTTP this is a logged 500.
      await expect(
        app.get(CardMoveService).move(card.id, user.id, null, { toColumnId: done.id }),
      ).rejects.toThrow(/outbox down/);
    } finally {
      await prisma.client.$executeRawUnsafe(`DROP TRIGGER test_fail_outbox ON "OutboxEvent"`);
      await prisma.client.$executeRawUnsafe(`DROP FUNCTION test_fail_outbox()`);
    }
    expect(await activityOf(board.id)).toEqual([]);
    expect(await prisma.client.outboxEvent.count({ where: { boardId: board.id } })).toBe(0);
    expect(await cardRow(card.id)).toMatchObject({
      columnId: todo.id,
      position: card.position,
      completedAt: null,
    });
    expect(await versionOf(board.id)).toBe(0n);

    await agent.post(`${API}/cards/${card.id}/move`).send({ toColumnId: done.id }).expect(200);
    expect((await activityOf(board.id)).map((e) => e.boardVersion)).toEqual([1n]);
    expect((await eventsOf(board.id)).map((e) => e.boardVersion)).toEqual(['1']);
  });

  it('a replayed X-Client-Mutation-Id answers the original result without moving again', async () => {
    const { board, agent } = await onBoard();
    const todo = await createColumn(board.id);
    const doing = await createColumn(board.id);
    const card = await createCard(todo.id);
    const cmid = randomUUID();
    const move = () =>
      agent
        .post(`${API}/cards/${card.id}/move`)
        .set('X-Client-Mutation-Id', cmid)
        .send({ toColumnId: doing.id });

    const first = await move().expect(200);
    expect(first.body).toEqual({ position: expect.any(String), boardVersion: '1' });
    // Moved back by another mutation; the replay must not undo that.
    await agent.post(`${API}/cards/${card.id}/move`).send({ toColumnId: todo.id }).expect(200);

    const replay = await move();
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect((await cardRow(card.id)).columnId).toBe(todo.id);
    expect(await versionOf(board.id)).toBe(2n);
    expect(await activityOf(board.id)).toHaveLength(2);
  });

  it('SC-004: 20 concurrent moves of different cards plus 10 of one card leave every card in exactly one column, without duplicates', async () => {
    const { board, agent } = await onBoard();
    const source = await createColumn(board.id, { name: 'Source' });
    const left = await createColumn(board.id, { name: 'Left' });
    const right = await createColumn(board.id, { name: 'Right', category: 'DONE' });
    const movers = [];
    for (let i = 0; i < 20; i++) movers.push(await createCard(source.id, { title: `M${i}` }));
    const hot = await createCard(source.id, { title: 'Hot' });
    // Anchors never move, so every neighbour given below is valid whatever the interleaving.
    const anchors = {
      [left.id]: [await createCard(left.id), await createCard(left.id)],
      [right.id]: [await createCard(right.id), await createCard(right.id)],
    };
    const total = movers.length + 1 + 4;

    const targetOf = (i: number) => (i % 2 === 0 ? left.id : right.id);
    const bodyFor = (i: number, neighbour: 'afterCardId' | 'beforeCardId') => {
      const toColumnId = targetOf(i);
      if (i % 5 === 0) return { toColumnId };
      return { toColumnId, [neighbour]: anchors[toColumnId]![(i >> 1) % 2]!.id };
    };
    const requests: { cardId: string; body: object; res: Promise<Response> }[] = [];
    movers.forEach((card, i) => {
      const body = bodyFor(i, 'afterCardId');
      requests.push({
        cardId: card.id,
        body,
        res: agent.post(`${API}/cards/${card.id}/move`).send(body),
      });
    });
    for (let i = 0; i < 10; i++) {
      const body = bodyFor(i + 1, 'beforeCardId');
      requests.push({
        cardId: hot.id,
        body,
        res: agent.post(`${API}/cards/${hot.id}/move`).send(body),
      });
    }
    const responses = await Promise.all(requests.map((r) => r.res));

    for (const res of responses) expect(res.status, JSON.stringify(res.body)).toBe(200);
    // One version per move, none shared, none skipped.
    const versions = responses.map((res) => Number(res.body.boardVersion)).sort((x, y) => x - y);
    expect(versions).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(await versionOf(board.id)).toBe(30n);
    expect(await activityOf(board.id)).toHaveLength(30);
    expect(await prisma.client.outboxEvent.count({ where: { boardId: board.id } })).toBe(30);

    // Every card exactly once, in one of the board's columns, with keys unique per column.
    const cards = await prisma.client.card.findMany({ where: { boardId: board.id } });
    expect(cards).toHaveLength(total);
    expect(new Set(cards.map((c) => c.id)).size).toBe(total);
    for (const columnId of [source.id, left.id, right.id]) {
      const keys = cards.filter((c) => c.columnId === columnId).map((c) => c.position);
      expect(new Set(keys).size).toBe(keys.length);
    }
    expect(await cardsIn(source.id)).toEqual([]);
    movers.forEach((card, i) => {
      expect(cards.find((c) => c.id === card.id)?.columnId).toBe(targetOf(i));
    });
    // The hot card sits where its last applied move (highest version) put it.
    const hotMoves = requests
      .map((r, i) => ({ ...r, response: responses[i]! }))
      .filter((r) => r.cardId === hot.id)
      .sort((m, n) => Number(m.response.body.boardVersion) - Number(n.response.body.boardVersion));
    const lastHot = hotMoves.at(-1)!;
    expect(cards.find((c) => c.id === hot.id)).toMatchObject({
      columnId: (lastHot.body as { toColumnId: string }).toColumnId,
      position: lastHot.response.body.position,
    });

    const snapshot = (await agent.get(`${API}/boards/${board.id}`).expect(200))
      .body as BoardSnapshot;
    expect(snapshot.boardVersion).toBe('30');
    expect(new Set(snapshot.cards.map((c) => c.id)).size).toBe(total);
    expect(snapshot.cards).toHaveLength(total);
  });
});

describe('column rebalance', () => {
  /** Two neighbours with no short key between them. */
  const TIGHT = ['a0', `a0${'0'.repeat(50)}1`] as const;

  it('a move that produced a key over the limit schedules one rebalance-column job', async () => {
    const { board, agent } = await onBoard();
    const tight = await createColumn(board.id);
    const other = await createColumn(board.id);
    const low = await createCard(tight.id, { position: TIGHT[0] });
    await createCard(tight.id, { position: TIGHT[1] });
    const x = await createCard(other.id);
    const y = await createCard(other.id);
    const queue = app.get<Queue>(getQueueToken(MAINTENANCE_QUEUE));

    const res = await agent
      .post(`${API}/cards/${x.id}/move`)
      .send({ toColumnId: tight.id, afterCardId: low.id })
      .expect(200);
    expect(needsRebalance(res.body.position)).toBe(true);
    const job = await queue.getJob(rebalanceJobId(tight.id));
    expect(job).toMatchObject({ name: REBALANCE_COLUMN_JOB, data: { columnId: tight.id } });

    // Another long key before the job ran: still one job for the column.
    await agent
      .post(`${API}/cards/${y.id}/move`)
      .send({ toColumnId: tight.id, afterCardId: low.id })
      .expect(200);
    expect(await queue.getJobCountByTypes('waiting', 'delayed', 'prioritized')).toBe(1);

    // A short key schedules nothing.
    await queue.obliterate({ force: true });
    await agent.post(`${API}/cards/${x.id}/move`).send({ toColumnId: other.id }).expect(200);
    expect(await queue.getJobCountByTypes('waiting', 'delayed', 'prioritized')).toBe(0);
  });

  it('the job rewrites every card of the column with rebalance(count) as the system actor, one column.rebalanced event', async () => {
    const { board, admin } = await onBoard();
    const column = await createColumn(board.id);
    const other = await createColumn(board.id);
    const a = await createCard(column.id, { position: TIGHT[0] });
    const b = await createCard(column.id, {
      position: `a0${'0'.repeat(51)}V`,
      archivedAt: new Date(),
    });
    const c = await createCard(column.id, { position: TIGHT[1] });
    const untouched = await createCard(other.id);
    const processor = new ColumnRebalanceProcessor(prisma, app.get(BoardTxService));

    await processor.run(column.id);

    const keys = rebalance(3);
    const rows = await prisma.client.card.findMany({
      where: { columnId: column.id },
      orderBy: POSITION_ORDER,
    });
    expect(rows.map((r) => [r.id, r.position, r.updatedById])).toEqual([
      [a.id, keys[0], admin.id],
      [b.id, keys[1], admin.id],
      [c.id, keys[2], admin.id],
    ]);
    expect((await cardRow(untouched.id)).position).toBe(untouched.position);
    expect(await versionOf(board.id)).toBe(1n);
    const activity = await activityOf(board.id);
    expect(activity.map((e) => [e.type, e.actorId, e.cardId, e.data])).toEqual([
      ['column.rebalanced', null, null, { columnId: column.id, system: 'rebalance' }],
    ]);
    const events = await eventsOf(board.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'column.rebalanced',
      actorId: null,
      boardVersion: '1',
      payload: {
        columnId: column.id,
        positions: [
          { cardId: a.id, position: keys[0] },
          { cardId: b.id, position: keys[1] },
          { cardId: c.id, position: keys[2] },
        ],
      },
    });
  });

  it('the job does nothing for a deleted column or an archived (read-only) board', async () => {
    const { board } = await onBoard();
    const column = await createColumn(board.id);
    await createCard(column.id, { position: TIGHT[1] });
    await prisma.client.board.update({ where: { id: board.id }, data: { archivedAt: new Date() } });
    const processor = new ColumnRebalanceProcessor(prisma, app.get(BoardTxService));

    await processor.run(column.id);
    await processor.run(randomUUID());

    expect(await versionOf(board.id)).toBe(0n);
    expect(await activityOf(board.id)).toEqual([]);
  });
});

/** `METHOD path` of every non-GET route of the board, column and card controllers. */
function mutationRoutes(): string[] {
  const routes: string[] = [];
  for (const controller of [
    BoardsController,
    BoardMembersController,
    ColumnsController,
    CardsController,
  ]) {
    const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string;
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler: unknown = Reflect.get(controller.prototype as object, name);
      if (name === 'constructor' || typeof handler !== 'function') continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (method === undefined || method === RequestMethod.GET) continue;
      const path = Reflect.getMetadata(PATH_METADATA, handler) as string;
      const full = [prefix, path].filter((p) => p && p !== '/').join('/');
      routes.push(`${RequestMethod[method]} ${full}`);
    }
  }
  return routes.sort();
}

describe('every board, column and card mutation endpoint', () => {
  type Ctx = Awaited<ReturnType<typeof sweepBoard>>;
  /** The row whose `updatedById` the mutation sets, or null when it deletes its row. */
  type Updated = { model: 'board' | 'column' | 'card'; id: string } | null;
  interface Case {
    call: (ctx: Ctx) => Promise<Response>;
    updated: (ctx: Ctx, res: Response) => Updated;
  }

  async function sweepBoard() {
    const { board, wid, admin, user, agent } = await onBoard('ADMIN');
    const column = await createColumn(board.id);
    const archivedColumn = await createColumn(board.id, { archivedAt: new Date() });
    const done = await createColumn(board.id, { category: 'DONE' });
    const card = await createCard(column.id);
    const archivedCard = await createCard(column.id, { archivedAt: new Date() });
    const other = await createUser();
    await addMember(wid, other.id, 'MEMBER');
    await addBoardMember(board.id, other.id, 'VIEWER');
    return {
      board,
      wid,
      admin,
      user,
      agent,
      column,
      archivedColumn,
      done,
      card,
      archivedCard,
      other,
    };
  }

  /**
   * DELETE /boards/:bid is the documented exception: the ActivityEvent would be deleted with the
   * board, so it writes only a `board.deleted` outbox event (BoardsService.delete).
   */
  const EXCEPTIONS = ['DELETE boards/:bid'];

  const onBoardRow = (ctx: Ctx): Updated => ({ model: 'board', id: ctx.board.id });
  const CASES: Record<string, Case> = {
    'POST workspaces/:wid/boards': {
      call: (ctx) => ctx.agent.post(`${API}/workspaces/${ctx.wid}/boards`).send({ name: 'New' }),
      updated: (_ctx, res) => ({ model: 'board', id: res.body.id as string }),
    },
    'PATCH boards/:bid': {
      call: (ctx) => ctx.agent.patch(`${API}/boards/${ctx.board.id}`).send({ name: 'Renamed' }),
      updated: onBoardRow,
    },
    'POST boards/:bid/archive': {
      call: (ctx) => ctx.agent.post(`${API}/boards/${ctx.board.id}/archive`),
      updated: onBoardRow,
    },
    'POST boards/:bid/restore': {
      call: async (ctx) => {
        await prisma.client.board.update({
          where: { id: ctx.board.id },
          data: { archivedAt: new Date() },
        });
        return ctx.agent.post(`${API}/boards/${ctx.board.id}/restore`);
      },
      updated: onBoardRow,
    },
    'PUT boards/:bid/members/:uid': {
      call: (ctx) =>
        ctx.agent
          .put(`${API}/boards/${ctx.board.id}/members/${ctx.other.id}`)
          .send({ role: 'MEMBER' }),
      updated: onBoardRow,
    },
    'DELETE boards/:bid/members/:uid': {
      call: (ctx) => ctx.agent.delete(`${API}/boards/${ctx.board.id}/members/${ctx.other.id}`),
      updated: onBoardRow,
    },
    'POST boards/:bid/columns': {
      call: (ctx) => ctx.agent.post(`${API}/boards/${ctx.board.id}/columns`).send({ name: 'C' }),
      updated: (_ctx, res) => ({ model: 'column', id: res.body.id as string }),
    },
    'PATCH columns/:cid': {
      call: (ctx) => ctx.agent.patch(`${API}/columns/${ctx.column.id}`).send({ name: 'Renamed' }),
      updated: (ctx) => ({ model: 'column', id: ctx.column.id }),
    },
    'POST columns/:cid/archive': {
      call: (ctx) => ctx.agent.post(`${API}/columns/${ctx.column.id}/archive`),
      updated: (ctx) => ({ model: 'column', id: ctx.column.id }),
    },
    'POST columns/:cid/restore': {
      call: (ctx) => ctx.agent.post(`${API}/columns/${ctx.archivedColumn.id}/restore`),
      updated: (ctx) => ({ model: 'column', id: ctx.archivedColumn.id }),
    },
    'POST columns/:cid/cards': {
      call: (ctx) => ctx.agent.post(`${API}/columns/${ctx.column.id}/cards`).send({ title: 'T' }),
      updated: (_ctx, res) => ({ model: 'card', id: res.body.id as string }),
    },
    'PATCH cards/:id': {
      call: (ctx) => ctx.agent.patch(`${API}/cards/${ctx.card.id}`).send({ title: 'Renamed' }),
      updated: (ctx) => ({ model: 'card', id: ctx.card.id }),
    },
    'POST cards/:id/archive': {
      call: (ctx) => ctx.agent.post(`${API}/cards/${ctx.card.id}/archive`),
      updated: (ctx) => ({ model: 'card', id: ctx.card.id }),
    },
    'POST cards/:id/restore': {
      call: (ctx) => ctx.agent.post(`${API}/cards/${ctx.archivedCard.id}/restore`),
      updated: (ctx) => ({ model: 'card', id: ctx.archivedCard.id }),
    },
    'DELETE cards/:id': {
      call: (ctx) => ctx.agent.delete(`${API}/cards/${ctx.archivedCard.id}`),
      updated: () => null,
    },
    'POST cards/:id/move': {
      call: (ctx) =>
        ctx.agent.post(`${API}/cards/${ctx.card.id}/move`).send({ toColumnId: ctx.done.id }),
      updated: (ctx) => ({ model: 'card', id: ctx.card.id }),
    },
  };

  it('are all covered here (DELETE /boards/:bid being the documented exception)', () => {
    expect([...Object.keys(CASES), ...EXCEPTIONS].sort()).toEqual(mutationRoutes());
  });

  it.each(Object.keys(CASES))(
    '%s writes exactly one ActivityEvent by the actor, bumps the version once and sets updatedById',
    async (route) => {
      const ctx = await sweepBoard();
      const { call, updated } = CASES[route]!;
      const activityBefore = await prisma.client.activityEvent.count();

      const res = await call(ctx);

      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      const activity = await prisma.client.activityEvent.findMany({
        orderBy: { id: 'asc' },
        skip: activityBefore,
      });
      expect(activity).toHaveLength(1);
      expect(activity[0]!.actorId).toBe(ctx.user.id);
      const boardId = activity[0]!.boardId;
      expect(res.body.boardVersion).toBe(activity[0]!.boardVersion.toString());
      expect(await versionOf(boardId)).toBe(activity[0]!.boardVersion);

      const row = updated(ctx, res);
      if (row) {
        const { updatedById } = await (
          prisma.client[row.model] as unknown as {
            findUniqueOrThrow(args: object): Promise<{ updatedById: string }>;
          }
        ).findUniqueOrThrow({ where: { id: row.id } });
        expect(updatedById).toBe(ctx.user.id);
      }
    },
  );
});
