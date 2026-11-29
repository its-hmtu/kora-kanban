import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { boardEventEnvelope, ErrorCode } from '@kora/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../src/generated/prisma/client';
import { DomainError } from '../../src/common/errors/domain-error';
import { BoardTxService } from '../../src/modules/boards/board-tx.service';
import { waitForLockWaiter } from '../setup/db-locks';
import { createBoard, createCard, createColumn, createUser } from '../setup/factories';
import { closeHarness, createTestApp, getPrisma, resetDb } from '../setup/test-app';

describe('BoardTxService', () => {
  let app: NestExpressApplication;
  let tx: BoardTxService;

  beforeAll(async () => {
    app = await createTestApp();
    tx = app.get(BoardTxService);
  });
  beforeEach(resetDb);
  afterAll(closeHarness);

  const OP = { operation: 'test.op' };
  const note = (type = 'board.noted', data: Prisma.InputJsonObject = {}) => ({ type, data });

  async function boardRow(id: string) {
    const prisma = await getPrisma();
    return prisma.client.board.findUniqueOrThrow({ where: { id } });
  }
  async function activityOf(boardId: string) {
    const prisma = await getPrisma();
    return prisma.client.activityEvent.findMany({
      where: { boardId },
      orderBy: { boardVersion: 'asc' },
    });
  }
  async function outboxOf(boardId: string) {
    const prisma = await getPrisma();
    return prisma.client.outboxEvent.findMany({ where: { boardId }, orderBy: { id: 'asc' } });
  }

  it('bumps the version once per run and writes the activity and outbox rows with it', async () => {
    const actor = await createUser();
    const board = await createBoard();
    const cmid = randomUUID();

    const first = await tx.run(
      board.id,
      actor.id,
      cmid,
      async () => ({
        result: { ok: 1 },
        activity: [note('board.noted', { n: 1 })],
        events: [
          { type: 'board.updated', payload: { name: 'x' } },
          { type: 'label.changed', payload: { id: 'l' } },
        ],
      }),
      OP,
    );
    expect(first).toEqual({ result: { ok: 1 }, boardVersion: '1', status: 200 });

    const second = await tx.run(board.id, actor.id, null, async () => ({
      result: 'two',
      activity: [note(), note()],
      events: [],
    }));
    expect(second.boardVersion).toBe('2');
    expect((await boardRow(board.id)).version).toBe(2n);

    const activity = await activityOf(board.id);
    expect(activity.map((a) => [a.type, a.boardVersion, a.actorId])).toEqual([
      ['board.noted', 1n, actor.id],
      ['board.noted', 2n, actor.id],
      ['board.noted', 2n, actor.id],
    ]);
    expect(activity[0]?.data).toEqual({ n: 1 });

    const outbox = await outboxOf(board.id);
    expect(outbox).toHaveLength(2);
    for (const row of outbox) {
      expect(row.topic).toBe('board.event');
      expect(row.boardVersion).toBe(1n);
      expect(row.dispatchedAt).toBeNull();
      const envelope = boardEventEnvelope.parse(row.payload);
      expect(envelope).toMatchObject({
        boardId: board.id,
        boardVersion: '1',
        actorId: actor.id,
        clientMutationId: cmid,
      });
    }
    expect(outbox.map((r) => (r.payload as { type: string }).type)).toEqual([
      'board.updated',
      'label.changed',
    ]);
  });

  it('runs fn inside the transaction: a failure in fn leaves nothing behind', async () => {
    const actor = await createUser();
    const board = await createBoard();
    await expect(
      tx.run(
        board.id,
        actor.id,
        randomUUID(),
        async (t) => {
          await t.column.create({
            data: {
              boardId: board.id,
              name: 'Doomed',
              position: 'a0',
              category: 'TODO',
              createdById: actor.id,
              updatedById: actor.id,
            },
          });
          throw new Error('boom');
        },
        OP,
      ),
    ).rejects.toThrow('boom');
    const prisma = await getPrisma();
    expect(await prisma.client.column.count()).toBe(0);
    expect((await boardRow(board.id)).version).toBe(0n);
    expect(await prisma.client.processedMutation.count()).toBe(0);
  });

  it('a failure after the version bump rolls back the bump, the activity and the outbox', async () => {
    const actor = await createUser();
    const board = await createBoard();
    await expect(
      tx.run(board.id, actor.id, null, async () => ({
        result: null,
        // The second activity points at a card that does not exist → FK failure after the bump.
        activity: [note(), { type: 'card.noted', cardId: randomUUID(), data: {} }],
        events: [{ type: 'board.updated', payload: {} }],
      })),
    ).rejects.toThrow();
    expect((await boardRow(board.id)).version).toBe(0n);
    expect(await activityOf(board.id)).toEqual([]);
    expect(await outboxOf(board.id)).toEqual([]);
  });

  it('throws when the mutation records no activity', async () => {
    const actor = await createUser();
    const board = await createBoard();
    await expect(
      tx.run(board.id, actor.id, null, async () => ({ result: 1, activity: [], events: [] })),
    ).rejects.toThrow(new Error('mutation without activity'));
    expect((await boardRow(board.id)).version).toBe(0n);
  });

  it('replays a processed clientMutationId with the stored response, without running fn', async () => {
    const actor = await createUser();
    const board = await createBoard();
    const cmid = randomUUID();
    let calls = 0;
    const fn = async () => {
      calls++;
      return {
        result: { at: new Date('2026-01-02T03:04:05Z'), calls },
        activity: [note()],
        events: [],
      };
    };
    const first = await tx.run(board.id, actor.id, cmid, fn, { status: 201, operation: 'test.op' });
    expect(first.status).toBe(201);
    const replay = await tx.run(board.id, actor.id, cmid, fn, {
      status: 201,
      operation: 'test.op',
    });
    expect(calls).toBe(1);
    expect(replay).toEqual({
      result: { at: '2026-01-02T03:04:05.000Z', calls: 1 },
      boardVersion: '1',
      status: 201,
    });
    expect((await boardRow(board.id)).version).toBe(1n);
    expect(await activityOf(board.id)).toHaveLength(1);
  });

  it("answers 409 CONFLICT for another user's clientMutationId", async () => {
    const actor = await createUser();
    const other = await createUser();
    const board = await createBoard();
    const cmid = randomUUID();
    await tx.run(
      board.id,
      actor.id,
      cmid,
      async () => ({ result: 1, activity: [note()], events: [] }),
      OP,
    );
    let ran = false;
    const err = await tx
      .run(
        board.id,
        other.id,
        cmid,
        async () => {
          ran = true;
          return { result: 2, activity: [note()], events: [] };
        },
        OP,
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ code: ErrorCode.CONFLICT, status: 409 });
    expect(ran).toBe(false);
    expect((await boardRow(board.id)).version).toBe(1n);
  });

  it('two concurrent runs with one clientMutationId apply once and both answer the same', async () => {
    const actor = await createUser();
    const board = await createBoard();
    const cmid = randomUUID();
    let calls = 0;
    const fn = async () => {
      calls++;
      return { result: { calls }, activity: [note()], events: [] };
    };
    const [a, b] = await Promise.all([
      tx.run(board.id, actor.id, cmid, fn, OP),
      tx.run(board.id, actor.id, cmid, fn, OP),
    ]);
    expect(a).toEqual(b);
    expect((await boardRow(board.id)).version).toBe(1n);
    expect(await activityOf(board.id)).toHaveLength(1);
  });

  it('sets updatedById on the touched board, columns and cards', async () => {
    const actor = await createUser();
    const board = await createBoard();
    const col = await createColumn(board.id);
    const other = await createColumn(board.id);
    const card = await createCard(col.id);
    await tx.run(board.id, actor.id, null, async () => ({
      result: null,
      activity: [note()],
      events: [],
      touched: { boards: [board.id], columns: [col.id], cards: [card.id] },
    }));
    const prisma = await getPrisma();
    expect((await boardRow(board.id)).updatedById).toBe(actor.id);
    expect(
      (await prisma.client.column.findUniqueOrThrow({ where: { id: col.id } })).updatedById,
    ).toBe(actor.id);
    expect(
      (await prisma.client.column.findUniqueOrThrow({ where: { id: other.id } })).updatedById,
    ).toBe(board.createdById);
    expect(
      (await prisma.client.card.findUniqueOrThrow({ where: { id: card.id } })).updatedById,
    ).toBe(actor.id);
  });

  it('does not touch rows of another board', async () => {
    const actor = await createUser();
    const board = await createBoard();
    const foreign = await createBoard();
    const col = await createColumn(foreign.id);
    await tx.run(board.id, actor.id, null, async () => ({
      result: null,
      activity: [note()],
      events: [],
      touched: { boards: [foreign.id], columns: [col.id] },
    }));
    const prisma = await getPrisma();
    expect((await boardRow(foreign.id)).updatedById).toBe(foreign.createdById);
    expect(
      (await prisma.client.column.findUniqueOrThrow({ where: { id: col.id } })).updatedById,
    ).toBe(foreign.createdById);
  });

  it('leaves updatedById alone for the system actor (null) and records a null actor', async () => {
    const board = await createBoard();
    const res = await tx.run(board.id, null, null, async () => ({
      result: null,
      activity: [note()],
      events: [{ type: 'board.updated', payload: {} }],
      touched: { boards: [board.id] },
    }));
    expect(res.boardVersion).toBe('1');
    expect((await boardRow(board.id)).updatedById).toBe(board.createdById);
    expect((await activityOf(board.id))[0]?.actorId).toBeNull();
    expect(((await outboxOf(board.id))[0]?.payload as { actorId: unknown }).actorId).toBeNull();
  });

  it('answers 404 for a missing board', async () => {
    const actor = await createUser();
    const err = await tx
      .run(randomUUID(), actor.id, null, async () => ({
        result: 1,
        activity: [note()],
        events: [],
      }))
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND, status: 404 });
  });

  it('serializes concurrent runs on one board: versions are contiguous', async () => {
    const actor = await createUser();
    const board = await createBoard();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        tx.run(board.id, actor.id, null, async () => ({
          result: i,
          activity: [note()],
          events: [{ type: 'board.updated', payload: { i } }],
        })),
      ),
    );
    expect(results.map((r) => Number(r.boardVersion)).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect((await activityOf(board.id)).map((a) => a.boardVersion)).toEqual(
      Array.from({ length: 10 }, (_, i) => BigInt(i + 1)),
    );
  });

  it('takes the board lock before running fn', async () => {
    const actor = await createUser();
    const board = await createBoard();
    const prisma = await getPrisma();
    let release!: () => void;
    let ready!: () => void;
    const isLocked = new Promise<void>((resolve) => (ready = resolve));
    const held = prisma.client.$transaction(async (t) => {
      await t.$queryRaw`SELECT 1 FROM "Board" WHERE "id" = ${board.id}::uuid FOR UPDATE`;
      ready();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await isLocked;
    let ran = false;
    const pending = tx.run(board.id, actor.id, null, async () => {
      ran = true;
      return { result: null, activity: [note()], events: [] };
    });
    await waitForLockWaiter(1, '%"Board"%');
    expect(ran).toBe(false);
    release();
    await held;
    await pending;
    expect(ran).toBe(true);
  });

  it("takes the actor's (and the extra users') User rows FOR KEY SHARE first, without a clientMutationId too", async () => {
    const actor = await createUser();
    const other = await createUser();
    const board = await createBoard();
    const prisma = await getPrisma();
    for (const [locked, users] of [
      [actor.id, undefined],
      [other.id, [other.id]],
    ] as const) {
      let release!: () => void;
      let ready!: () => void;
      const isLocked = new Promise<void>((resolve) => (ready = resolve));
      const held = prisma.client.$transaction(async (t) => {
        await t.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${locked}::uuid FOR UPDATE`;
        ready();
        await new Promise<void>((resolve) => (release = resolve));
      });
      await isLocked;
      const order: string[] = [];
      const pending = tx.run(
        board.id,
        actor.id,
        null,
        async () => {
          order.push('fn');
          return { result: null, activity: [note()], events: [] };
        },
        { users, beforeBoardLock: async () => void order.push('before') },
      );
      await waitForLockWaiter(1, '%"User"%');
      expect(order).toEqual([]);
      release();
      await held;
      await pending;
      expect(order).toEqual(['before', 'fn']);
    }
  });

  it('runs beforeBoardLock in the transaction before taking the board lock', async () => {
    const actor = await createUser();
    const board = await createBoard();
    const prisma = await getPrisma();
    let release!: () => void;
    let ready!: () => void;
    const isLocked = new Promise<void>((resolve) => (ready = resolve));
    const held = prisma.client.$transaction(async (t) => {
      await t.$queryRaw`SELECT 1 FROM "Board" WHERE "id" = ${board.id}::uuid FOR UPDATE`;
      ready();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await isLocked;
    const order: string[] = [];
    const pending = tx.run(
      board.id,
      actor.id,
      null,
      async () => {
        order.push('fn');
        return { result: null, activity: [note()], events: [] };
      },
      {
        beforeBoardLock: async (t) => {
          order.push('before');
          await t.$executeRaw`UPDATE "User" SET "name" = 'Locked first' WHERE "id" = ${actor.id}::uuid`;
        },
      },
    );
    await waitForLockWaiter(1, '%"Board"%');
    expect(order).toEqual(['before']);
    release();
    await held;
    await pending;
    expect(order).toEqual(['before', 'fn']);
    // Same transaction: committed with the mutation, rolled back with it.
    const nameOf = async () =>
      (await prisma.client.user.findUniqueOrThrow({ where: { id: actor.id } })).name;
    expect(await nameOf()).toBe('Locked first');
    await expect(
      tx.run(board.id, actor.id, null, () => Promise.reject(new Error('boom')), {
        beforeBoardLock: async (t) => {
          await t.$executeRaw`UPDATE "User" SET "name" = 'Rolled back' WHERE "id" = ${actor.id}::uuid`;
        },
      }),
    ).rejects.toThrow('boom');
    expect(await nameOf()).toBe('Locked first');
  });

  it('a concurrent duplicate replays the original even when fn would fail on the new state', async () => {
    const actor = await createUser();
    const board = await createBoard();
    const card = await createCard((await createColumn(board.id)).id);
    const cmid = randomUUID();
    const del = () =>
      tx.run(
        board.id,
        actor.id,
        cmid,
        async (t) => {
          await t.card.delete({ where: { id: card.id } });
          return {
            result: { deleted: card.id },
            activity: [note('card.deleted')],
            events: [{ type: 'card.deleted' as const, payload: { cardId: card.id } }],
          };
        },
        { operation: 'cards.delete', status: 204 },
      );
    const [a, b] = await Promise.all([del(), del()]);
    expect(a).toEqual({ result: { deleted: card.id }, boardVersion: '1', status: 204 });
    expect(b).toEqual(a);
    expect((await boardRow(board.id)).version).toBe(1n);
  });

  it('answers 409 when a clientMutationId is replayed against another board or operation', async () => {
    const actor = await createUser();
    const board = await createBoard();
    const other = await createBoard();
    const cmid = randomUUID();
    const fn = async () => ({ result: 1, activity: [note()], events: [] });
    await tx.run(board.id, actor.id, cmid, fn, OP);
    for (const call of [
      () => tx.run(other.id, actor.id, cmid, fn, OP),
      () => tx.run(board.id, actor.id, cmid, fn, { operation: 'other.op' }),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toMatchObject({ code: ErrorCode.CONFLICT, status: 409 });
    }
    expect(await tx.run(board.id, actor.id, cmid, fn, OP)).toEqual({
      result: 1,
      boardVersion: '1',
      status: 200,
    });
    expect((await boardRow(other.id)).version).toBe(0n);
  });

  it('refuses any mutation of an archived board with 409 BOARD_ARCHIVED, unless allowArchived', async () => {
    const actor = await createUser();
    const board = await createBoard({ archivedAt: new Date() });
    let ran = false;
    const fn = async () => {
      ran = true;
      return { result: 1, activity: [note()], events: [] };
    };
    const err = await tx.run(board.id, actor.id, null, fn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({
      code: ErrorCode.CONFLICT,
      status: 409,
      details: { reason: 'BOARD_ARCHIVED' },
    });
    expect(ran).toBe(false);
    expect((await boardRow(board.id)).version).toBe(0n);

    expect(await tx.run(board.id, actor.id, null, fn, { allowArchived: true })).toMatchObject({
      boardVersion: '1',
    });
    expect(ran).toBe(true);
  });

  it('requires an operation name with a clientMutationId', async () => {
    const actor = await createUser();
    const board = await createBoard();
    await expect(
      tx.run(board.id, actor.id, randomUUID(), async () => ({
        result: 1,
        activity: [note()],
        events: [],
      })),
    ).rejects.toThrow(/operation/);
  });

  describe('create', () => {
    it('a concurrent duplicate create inserts one board and both answer the same', async () => {
      const actor = await createUser();
      const { workspaceId } = await createBoard({ createdById: actor.id });
      const cmid = randomUUID();
      let calls = 0;
      const create = () =>
        tx.create(
          actor.id,
          cmid,
          async (t) => {
            if (++calls > 1) throw new Error('fn ran twice');
            const board = await t.board.create({
              data: {
                workspaceId,
                name: 'Twin',
                visibility: 'PRIVATE',
                createdById: actor.id,
                updatedById: actor.id,
              },
            });
            return {
              boardId: board.id,
              result: { id: board.id },
              activity: [note('board.created')],
              events: [],
            };
          },
          { status: 201, operation: 'boards.create' },
        );
      const [a, b] = await Promise.all([create(), create()]);
      expect(b).toEqual(a);
      expect(calls).toBe(1);
      const prisma = await getPrisma();
      expect(await prisma.client.board.count({ where: { name: 'Twin' } })).toBe(1);
    });

    it('inserts the board in the same transaction and lands on version 1', async () => {
      const actor = await createUser();
      const { workspaceId } = await createBoard({ createdById: actor.id });
      const cmid = randomUUID();
      const res = await tx.create(
        actor.id,
        cmid,
        async (t) => {
          const board = await t.board.create({
            data: {
              workspaceId,
              name: 'New',
              visibility: 'PRIVATE',
              createdById: actor.id,
              updatedById: actor.id,
            },
          });
          return {
            boardId: board.id,
            result: { id: board.id },
            activity: [note('board.created')],
            events: [],
          };
        },
        { status: 201, operation: 'boards.create' },
      );
      expect(res.boardVersion).toBe('1');
      expect(res.status).toBe(201);
      expect((await boardRow(res.result.id)).version).toBe(1n);
      expect((await activityOf(res.result.id)).map((a) => [a.type, a.boardVersion])).toEqual([
        ['board.created', 1n],
      ]);

      // A replay does not create a second board.
      const replay = await tx.create(
        actor.id,
        cmid,
        async () => {
          throw new Error('must not run');
        },
        { status: 201, operation: 'boards.create' },
      );
      expect(replay).toEqual(res);
    });

    it('rolls the board back when the create records no activity', async () => {
      const actor = await createUser();
      const { workspaceId } = await createBoard({ createdById: actor.id });
      await expect(
        tx.create(actor.id, null, async (t) => {
          const board = await t.board.create({
            data: {
              workspaceId,
              name: 'New',
              visibility: 'PRIVATE',
              createdById: actor.id,
              updatedById: actor.id,
            },
          });
          return { boardId: board.id, result: null, activity: [], events: [] };
        }),
      ).rejects.toThrow('mutation without activity');
      const prisma = await getPrisma();
      expect(await prisma.client.board.count({ where: { name: 'New' } })).toBe(0);
    });
  });
});
