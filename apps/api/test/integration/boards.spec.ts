import { randomUUID } from 'node:crypto';
import {
  boardEventEnvelope,
  ErrorCode,
  type BoardRole,
  type CardDetail,
  type CardSummary,
  type ColumnDto,
  type BoardDto,
  type BoardSnapshot,
  type WorkspaceRole,
} from '@kora/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import { POSITION_ORDER, toCardSummary, toColumnDto } from '../../src/modules/boards/board-dto';
import { waitForLockWaiter } from '../setup/db-locks';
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

const validation = (fieldErrors: Record<string, string[]>) => ({
  error: {
    code: ErrorCode.VALIDATION,
    message: expect.any(String) as unknown,
    details: expect.objectContaining({ fieldErrors }) as unknown,
  },
});

/** A user who is a member of a fresh workspace with the given role. */
async function memberOf(role: WorkspaceRole, workspaceId?: string) {
  const user = await createUser();
  const wid = workspaceId ?? (await createWorkspace()).id;
  await addMember(wid, user.id, role);
  return { user, wid, agent: await agentFor(user) };
}

/** A board in `wid` that `adminId` administers (explicit BoardMember ADMIN). */
async function boardIn(
  wid: string,
  adminId: string,
  overrides: { name?: string; visibility?: 'PRIVATE' | 'WORKSPACE' } = {},
) {
  const board = await createBoard({ workspaceId: wid, createdById: adminId, ...overrides });
  await addBoardMember(board.id, adminId, 'ADMIN');
  return board;
}

const activityOf = (boardId: string) =>
  prisma.client.activityEvent.findMany({ where: { boardId }, orderBy: { id: 'asc' } });

const outboxOf = (boardId: string) =>
  prisma.client.outboxEvent.findMany({ where: { boardId }, orderBy: { id: 'asc' } });

describe('POST /workspaces/:wid/boards', () => {
  it('creates To Do / In Progress / Done (TODO / IN_PROGRESS / DONE) with template "default"', async () => {
    const { user, wid, agent } = await memberOf('MEMBER');

    const res = await agent
      .post(`${API}/workspaces/${wid}/boards`)
      .send({ name: '  Roadmap ', template: 'default', visibility: 'WORKSPACE' });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({
      id: expect.any(String) as unknown,
      workspaceId: wid,
      name: 'Roadmap',
      visibility: 'WORKSPACE',
      mode: 'KANBAN',
      archivedAt: null,
      createdAt: expect.any(String) as unknown,
      updatedAt: expect.any(String) as unknown,
      boardVersion: '1',
    });
    const id = (res.body as BoardDto).id;
    const columns = await prisma.client.column.findMany({
      where: { boardId: id },
      orderBy: { position: 'asc' },
    });
    expect(columns.map((c) => [c.name, c.category])).toEqual([
      ['To Do', 'TODO'],
      ['In Progress', 'IN_PROGRESS'],
      ['Done', 'DONE'],
    ]);
    expect(columns.every((c) => c.createdById === user.id && c.archivedAt === null)).toBe(true);
    expect(await prisma.client.boardMember.findMany({ where: { boardId: id } })).toEqual([
      { boardId: id, userId: user.id, role: 'ADMIN' },
    ]);
    const board = await prisma.client.board.findUniqueOrThrow({ where: { id } });
    expect(board).toMatchObject({ version: 1n, createdById: user.id, updatedById: user.id });
    const activity = await activityOf(id);
    expect(activity.map((a) => [a.type, a.boardVersion, a.actorId])).toEqual([
      ['board.created', 1n, user.id],
    ]);
  });

  it('defaults to a private board from the default template', async () => {
    const { wid, agent } = await memberOf('ADMIN');
    const res = await agent.post(`${API}/workspaces/${wid}/boards`).send({ name: 'B' }).expect(201);
    expect(res.body).toMatchObject({ visibility: 'PRIVATE' });
    expect(await prisma.client.column.count({ where: { boardId: res.body.id } })).toBe(3);
  });

  it('creates no columns with template "blank"', async () => {
    const { wid, agent } = await memberOf('OWNER');
    const res = await agent
      .post(`${API}/workspaces/${wid}/boards`)
      .send({ name: 'Empty', template: 'blank' })
      .expect(201);
    expect(await prisma.client.column.count({ where: { boardId: res.body.id } })).toBe(0);
    expect(await prisma.client.boardMember.count({ where: { boardId: res.body.id } })).toBe(1);
  });

  it('rejects a board name over 100 characters (or blank) with 422 and creates nothing', async () => {
    const { wid, agent } = await memberOf('MEMBER');
    for (const name of ['n'.repeat(101), '   ']) {
      const res = await agent.post(`${API}/workspaces/${wid}/boards`).send({ name });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe(ErrorCode.VALIDATION);
      expect(res.body.error.details.fieldErrors.name).toBeDefined();
    }
    expect(await prisma.client.board.count()).toBe(0);
    await agent
      .post(`${API}/workspaces/${wid}/boards`)
      .send({ name: 'n'.repeat(100) })
      .expect(201);
  });

  it('replays a repeated X-Client-Mutation-Id: one board, the same answer', async () => {
    const { wid, agent } = await memberOf('MEMBER');
    const cmid = randomUUID();
    const send = () =>
      agent
        .post(`${API}/workspaces/${wid}/boards`)
        .set('X-Client-Mutation-Id', cmid)
        .send({ name: 'Once' });
    const first = await send();
    const second = await send();
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(await prisma.client.board.count()).toBe(1);
  });

  it('rejects a malformed X-Client-Mutation-Id with 422', async () => {
    const { wid, agent } = await memberOf('MEMBER');
    const res = await agent
      .post(`${API}/workspaces/${wid}/boards`)
      .set('X-Client-Mutation-Id', 'not-a-uuid')
      .send({ name: 'B' });
    expect(res.status).toBe(422);
    expect(await prisma.client.board.count()).toBe(0);
  });

  it('waits for a concurrent removal of the creator from the workspace, then creates nothing (404)', async () => {
    const { user, wid, agent } = await memberOf('MEMBER');
    let release!: () => void;
    let ready!: () => void;
    const isLocked = new Promise<void>((resolve) => (ready = resolve));
    const removal = prisma.client.$transaction(async (t) => {
      await t.$queryRaw`
        SELECT 1 FROM "WorkspaceMember"
        WHERE "workspaceId" = ${wid}::uuid AND "userId" = ${user.id}::uuid FOR UPDATE`;
      await t.workspaceMember.delete({
        where: { workspaceId_userId: { workspaceId: wid, userId: user.id } },
      });
      ready();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await isLocked;
    const pending = agent
      .post(`${API}/workspaces/${wid}/boards`)
      .send({ name: 'Late' })
      .then((r) => r);
    await waitForLockWaiter(1, '%"WorkspaceMember"%');
    release();
    await removal;
    const res = await pending;
    expect(res.status).toBe(404);
    expect(await prisma.client.board.count()).toBe(0);
    expect(await prisma.client.boardMember.count()).toBe(0);
  });

  it('is 403 for a workspace Viewer and 404 for a non-member', async () => {
    const { wid, agent } = await memberOf('VIEWER');
    expect((await agent.post(`${API}/workspaces/${wid}/boards`).send({ name: 'B' })).status).toBe(
      403,
    );
    const outsider = await agentFor(await createUser());
    expect(
      (await outsider.post(`${API}/workspaces/${wid}/boards`).send({ name: 'B' })).status,
    ).toBe(404);
    expect(await prisma.client.board.count()).toBe(0);
  });
});

describe('GET /workspaces/:wid/boards', () => {
  async function setup() {
    const owner = await memberOf('OWNER');
    const wid = owner.wid;
    const creator = await memberOf('ADMIN', wid);
    const open = await boardIn(wid, creator.user.id, { name: 'Open', visibility: 'WORKSPACE' });
    const secret = await boardIn(wid, creator.user.id, { name: 'Secret' });
    const shared = await boardIn(wid, creator.user.id, { name: 'Shared' });
    const archived = await boardIn(wid, creator.user.id, {
      name: 'Archived',
      visibility: 'WORKSPACE',
    });
    await prisma.client.board.update({
      where: { id: archived.id },
      data: { archivedAt: new Date(), archivedById: creator.user.id },
    });
    await boardIn((await createWorkspace()).id, creator.user.id, {
      name: 'Elsewhere',
      visibility: 'WORKSPACE',
    });
    return { owner, wid, open, secret, shared, archived };
  }
  const names = (body: BoardDto[]) => body.map((b) => b.name);

  it('lists every non-archived board, sorted by name, to an Owner', async () => {
    const { owner, wid } = await setup();
    const res = await owner.agent.get(`${API}/workspaces/${wid}/boards`).expect(200);
    expect(names(res.body)).toEqual(['Open', 'Secret', 'Shared']);
    expect(res.body[0]).toEqual({
      id: expect.any(String) as unknown,
      workspaceId: wid,
      name: 'Open',
      visibility: 'WORKSPACE',
      mode: 'KANBAN',
      archivedAt: null,
      createdAt: expect.any(String) as unknown,
      updatedAt: expect.any(String) as unknown,
    });
  });

  it('lists only the boards a Member or Viewer can access', async () => {
    const { wid, shared } = await setup();
    const member = await memberOf('MEMBER', wid);
    await addBoardMember(shared.id, member.user.id, 'VIEWER');
    const viewer = await memberOf('VIEWER', wid);
    expect(
      names((await member.agent.get(`${API}/workspaces/${wid}/boards`).expect(200)).body),
    ).toEqual(['Open', 'Shared']);
    expect(
      names((await viewer.agent.get(`${API}/workspaces/${wid}/boards`).expect(200)).body),
    ).toEqual(['Open']);
  });

  it('lists the accessible archived boards with ?archived=true', async () => {
    const { owner, wid, archived } = await setup();
    const res = await owner.agent.get(`${API}/workspaces/${wid}/boards?archived=true`).expect(200);
    expect(res.body).toEqual([
      expect.objectContaining({ id: archived.id, archivedAt: expect.any(String) }),
    ]);
    const member = await memberOf('MEMBER', wid);
    expect(
      names((await member.agent.get(`${API}/workspaces/${wid}/boards?archived=true`)).body),
    ).toEqual(['Archived']);
    expect((await owner.agent.get(`${API}/workspaces/${wid}/boards?archived=maybe`)).status).toBe(
      422,
    );
  });

  it('is 404 for a non-member', async () => {
    const { wid } = await setup();
    const outsider = await agentFor(await createUser());
    expect((await outsider.get(`${API}/workspaces/${wid}/boards`)).status).toBe(404);
  });
});

describe('GET /boards/:bid', () => {
  it('returns the snapshot: non-archived columns and cards ordered by position', async () => {
    const { user, wid, agent } = await memberOf('MEMBER');
    const board = await boardIn(wid, user.id, { name: 'Snap' });
    await prisma.client.board.update({ where: { id: board.id }, data: { version: 7n } });
    const c1 = await createColumn(board.id, { name: 'First', position: 'a1' });
    const c2 = await createColumn(board.id, { name: 'Second', category: 'DONE', position: 'Zz' });
    await createColumn(board.id, { name: 'Gone', position: 'a2', archivedAt: new Date() });
    const k2 = await createCard(c1.id, { title: 'Later', position: 'a5' });
    const k1 = await createCard(c1.id, {
      title: 'Sooner',
      position: 'a4',
      priority: 'HIGH',
      dueDate: new Date('2026-12-01T00:00:00.000Z'),
    });
    await createCard(c1.id, { title: 'Archived', position: 'a3', archivedAt: new Date() });
    const label = await prisma.client.label.create({
      data: { boardId: board.id, name: 'Bug', color: 'red' },
    });

    const res = await agent.get(`${API}/boards/${board.id}`).expect(200);
    const snap = res.body as BoardSnapshot;
    expect(snap.boardVersion).toBe('7');
    expect(snap.board).toMatchObject({ id: board.id, name: 'Snap', workspaceId: wid });
    expect(snap.columns).toEqual([
      { id: c2.id, name: 'Second', position: 'Zz', category: 'DONE' },
      { id: c1.id, name: 'First', position: 'a1', category: 'TODO' },
    ]);
    expect(snap.cards).toEqual([
      {
        id: k1.id,
        number: k1.number,
        title: 'Sooner',
        columnId: c1.id,
        position: 'a4',
        priority: 'HIGH',
        dueDate: '2026-12-01T00:00:00.000Z',
        assigneeIds: [],
        labelIds: [],
        checklistProgress: { done: 0, total: 0 },
        commentCount: 0,
        attachmentCount: 0,
        isBlocked: false,
      },
      expect.objectContaining({ id: k2.id, title: 'Later', dueDate: null }),
    ]);
    expect(snap.labels).toEqual([{ id: label.id, name: 'Bug', color: 'red' }]);
    expect(snap.members).toEqual([
      { userId: user.id, name: user.name, avatarUrl: null, role: 'ADMIN', implicit: false },
    ]);
  });

  it("includes the caller's effective role as myRole", async () => {
    const { user, wid, agent } = await memberOf('MEMBER');
    const board = await boardIn(wid, user.id, { visibility: 'WORKSPACE' });
    const snapOf = async (a: typeof agent) =>
      (await a.get(`${API}/boards/${board.id}`).expect(200)).body as BoardSnapshot;
    expect((await snapOf(agent)).myRole).toBe('ADMIN');
    // Implicit access through WORKSPACE visibility (not listed in `members`).
    const implicit = await memberOf('MEMBER', wid);
    expect((await snapOf(implicit.agent)).myRole).toBe('MEMBER');
    // A workspace Viewer is capped at VIEWER even with an explicit board role.
    const viewer = await memberOf('VIEWER', wid);
    await addBoardMember(board.id, viewer.user.id, 'ADMIN');
    expect((await snapOf(viewer.agent)).myRole).toBe('VIEWER');
    const owner = await memberOf('OWNER', wid);
    expect((await snapOf(owner.agent)).myRole).toBe('ADMIN');
  });

  it('is 404 for a board the caller cannot access, and for a missing board', async () => {
    const { user, wid } = await memberOf('ADMIN');
    const board = await boardIn(wid, user.id);
    const member = await memberOf('MEMBER', wid);
    expect((await member.agent.get(`${API}/boards/${board.id}`)).status).toBe(404);
    expect((await member.agent.get(`${API}/boards/${randomUUID()}`)).status).toBe(404);
  });
});

describe('PATCH /boards/:bid', () => {
  it('renames and changes visibility, recording board.updated', async () => {
    const { user, wid, agent } = await memberOf('MEMBER');
    const board = await boardIn(wid, user.id, { name: 'Old' });
    const res = await agent
      .patch(`${API}/boards/${board.id}`)
      .send({ name: ' New ', visibility: 'WORKSPACE' })
      .expect(200);
    expect(res.body).toMatchObject({
      id: board.id,
      name: 'New',
      visibility: 'WORKSPACE',
      boardVersion: '1',
    });
    const activity = await activityOf(board.id);
    expect(activity.map((a) => [a.type, a.data])).toEqual([
      [
        'board.updated',
        { name: { from: 'Old', to: 'New' }, visibility: { from: 'PRIVATE', to: 'WORKSPACE' } },
      ],
    ]);
    const [event] = await outboxOf(board.id);
    expect(boardEventEnvelope.parse(event?.payload)).toMatchObject({
      type: 'board.updated',
      boardVersion: '1',
      payload: { name: 'New', visibility: 'WORKSPACE' },
    });
  });

  it('rejects a name over 100 characters, an empty patch and unknown fields with 422', async () => {
    const { user, wid, agent } = await memberOf('MEMBER');
    const board = await boardIn(wid, user.id, { name: 'Same' });
    for (const body of [{ name: 'n'.repeat(101) }, {}, { mode: 'SCRUM' }]) {
      expect((await agent.patch(`${API}/boards/${board.id}`).send(body)).status).toBe(422);
    }
    expect(await prisma.client.board.findUniqueOrThrow({ where: { id: board.id } })).toMatchObject({
      name: 'Same',
      version: 0n,
    });
  });

  it('is 403 for a board Member', async () => {
    const { user, wid } = await memberOf('ADMIN');
    const board = await boardIn(wid, user.id);
    const member = await memberOf('MEMBER', wid);
    await addBoardMember(board.id, member.user.id, 'MEMBER');
    expect((await member.agent.patch(`${API}/boards/${board.id}`).send({ name: 'X' })).status).toBe(
      403,
    );
  });
});

describe('POST /boards/:bid/archive and /restore', () => {
  it('archives and restores the board, one activity and one event each', async () => {
    const { user, wid, agent } = await memberOf('MEMBER');
    const board = await boardIn(wid, user.id);

    const archived = await agent.post(`${API}/boards/${board.id}/archive`).expect(200);
    expect(archived.body).toMatchObject({ archivedAt: expect.any(String), boardVersion: '1' });
    expect(await prisma.client.board.findUniqueOrThrow({ where: { id: board.id } })).toMatchObject({
      archivedById: user.id,
    });
    expect((await agent.post(`${API}/boards/${board.id}/archive`)).status).toBe(409);

    const restored = await agent.post(`${API}/boards/${board.id}/restore`).expect(200);
    expect(restored.body).toMatchObject({ archivedAt: null, boardVersion: '2' });
    expect(await prisma.client.board.findUniqueOrThrow({ where: { id: board.id } })).toMatchObject({
      archivedAt: null,
      archivedById: null,
    });
    expect((await agent.post(`${API}/boards/${board.id}/restore`)).status).toBe(409);

    expect((await activityOf(board.id)).map((a) => a.type)).toEqual([
      'board.archived',
      'board.restored',
    ]);
    const events = (await outboxOf(board.id)).map((e) => boardEventEnvelope.parse(e.payload));
    expect(events.map((e) => [e.type, e.payload])).toEqual([
      ['board.archived', {}],
      ['board.updated', { archivedAt: null }],
    ]);
  });
});

describe('DELETE /boards/:bid', () => {
  it('requires {confirm: board name}: a mismatch is 422 CONFIRM_MISMATCH and deletes nothing', async () => {
    const { user, wid, agent } = await memberOf('MEMBER');
    const board = await boardIn(wid, user.id, { name: 'Keep Me' });
    for (const body of [{ confirm: 'keep me' }, { confirm: ' Keep Me' }, { confirm: 'Other' }]) {
      const res = await agent.delete(`${API}/boards/${board.id}`).send(body);
      expect(res.status).toBe(422);
      expect(res.body).toEqual(validation({ confirm: ['CONFIRM_MISMATCH'] }));
    }
    expect((await agent.delete(`${API}/boards/${board.id}`).send({})).status).toBe(422);
    expect(await prisma.client.board.count({ where: { id: board.id } })).toBe(1);
  });

  it('hard-deletes the board and everything on it once the name is confirmed', async () => {
    const { user, wid, agent } = await memberOf('MEMBER');
    const board = await boardIn(wid, user.id, { name: 'Doomed' });
    await prisma.client.board.update({ where: { id: board.id }, data: { version: 4n } });
    const column = await createColumn(board.id);
    await createCard(column.id);
    await prisma.client.activityEvent.create({
      data: {
        boardId: board.id,
        actorId: user.id,
        type: 'board.created',
        data: {},
        boardVersion: 1n,
      },
    });

    // A board delete stores no replay: X-Client-Mutation-Id is ignored, and a retry answers 404
    // (the client treats that as done).
    const cmid = randomUUID();
    const del = () =>
      agent
        .delete(`${API}/boards/${board.id}`)
        .set('X-Client-Mutation-Id', cmid)
        .send({ confirm: 'Doomed' });
    expect((await del()).status).toBe(204);
    expect((await del()).status).toBe(404);

    expect(await prisma.client.board.count({ where: { id: board.id } })).toBe(0);
    expect(await prisma.client.column.count({ where: { boardId: board.id } })).toBe(0);
    expect(await prisma.client.card.count({ where: { boardId: board.id } })).toBe(0);
    expect(await prisma.client.boardMember.count({ where: { boardId: board.id } })).toBe(0);
    // Documented exception to "every mutation records one ActivityEvent" (ledger ruling): the
    // board's history is deleted with it, so the deletion leaves no ActivityEvent.
    expect(await prisma.client.activityEvent.count({ where: { boardId: board.id } })).toBe(0);
    // Viewers still learn about it: the outbox (no FK) keeps a board.deleted event.
    const events = (await outboxOf(board.id)).map((e) => boardEventEnvelope.parse(e.payload));
    expect(
      events.map((e) => [e.type, e.boardVersion, e.actorId, e.clientMutationId, e.payload]),
    ).toEqual([['board.deleted', '5', user.id, null, {}]]);
    expect((await agent.get(`${API}/boards/${board.id}`)).status).toBe(404);
  });

  it('is 403 for a board Member', async () => {
    const { user, wid } = await memberOf('ADMIN');
    const board = await boardIn(wid, user.id, { name: 'B' });
    const member = await memberOf('MEMBER', wid);
    await addBoardMember(board.id, member.user.id, 'MEMBER');
    expect(
      (await member.agent.delete(`${API}/boards/${board.id}`).send({ confirm: 'B' })).status,
    ).toBe(403);
    expect(await prisma.client.board.count()).toBe(1);
  });
});

describe('GET /boards/:bid/archive-items', () => {
  it('lists archived columns and archived cards, most recently archived first', async () => {
    const { wid, agent } = await memberOf('VIEWER');
    const owner = await memberOf('OWNER', wid);
    const board = await boardIn(wid, owner.user.id, { visibility: 'WORKSPACE' });
    const live = await createColumn(board.id, { name: 'Live' });
    const gone = await createColumn(board.id, {
      name: 'Gone',
      archivedAt: new Date('2026-01-02T00:00:00.000Z'),
    });
    await createCard(live.id, { title: 'Active' });
    const old = await createCard(live.id, {
      title: 'Old',
      archivedAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    const recent = await createCard(gone.id, {
      title: 'Recent',
      archivedAt: new Date('2026-01-03T00:00:00.000Z'),
    });

    const res = await agent.get(`${API}/boards/${board.id}/archive-items`).expect(200);
    expect(res.body.columns).toEqual([
      {
        id: gone.id,
        name: 'Gone',
        position: gone.position,
        category: 'TODO',
        archivedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(res.body.cards.map((c: { id: string }) => c.id)).toEqual([recent.id, old.id]);
    expect(res.body.cards[0]).toMatchObject({
      title: 'Recent',
      columnId: gone.id,
      archivedAt: '2026-01-03T00:00:00.000Z',
    });
  });
});

describe('board routes', () => {
  it('require a session', async () => {
    const board = await createBoard();
    expect((await request(app.getHttpServer()).get(`${API}/boards/${board.id}`)).status).toBe(401);
  });
});

/** A board administered by a fresh workspace Member, and another Member with `role` on it. */
async function onBoard(role: BoardRole) {
  const admin = await memberOf('MEMBER');
  const board = await boardIn(admin.wid, admin.user.id);
  const actor = await memberOf('MEMBER', admin.wid);
  await addBoardMember(board.id, actor.user.id, role);
  return { board, admin, ...actor };
}

const eventsOf = async (boardId: string) =>
  (await outboxOf(boardId)).map((e) => boardEventEnvelope.parse(e.payload));

const columnsOf = (boardId: string) =>
  prisma.client.column.findMany({ where: { boardId, archivedAt: null }, orderBy: POSITION_ORDER });

describe('POST /boards/:bid/columns', () => {
  it('appends a TODO column at the end: 201, column.created activity and event', async () => {
    const { board, user, agent } = await onBoard('MEMBER');
    const first = await createColumn(board.id, { name: 'First' });

    const res = await agent.post(`${API}/boards/${board.id}/columns`).send({ name: ' Review ' });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const column = { id: expect.any(String), name: 'Review', position: expect.any(String) };
    expect(res.body).toEqual({ ...column, category: 'TODO', boardVersion: '1' });
    expect((res.body as ColumnDto).position > first.position).toBe(true);
    expect((await columnsOf(board.id)).map((c) => c.name)).toEqual(['First', 'Review']);
    const row = await prisma.client.column.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row).toMatchObject({ createdById: user.id, updatedById: user.id });
    const activity = await activityOf(board.id);
    expect(activity.map((a) => [a.type, a.actorId, a.boardVersion, a.data])).toEqual([
      ['column.created', user.id, 1n, { columnId: row.id, name: 'Review' }],
    ]);
    expect((await eventsOf(board.id)).map((e) => [e.type, e.payload])).toEqual([
      ['column.created', toColumnDto(row)],
    ]);
  });

  it('inserts right after afterColumnId; an unknown or archived one is 422', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const a = await createColumn(board.id, { name: 'A' });
    await createColumn(board.id, { name: 'B' });
    const gone = await createColumn(board.id, { name: 'Gone', archivedAt: new Date() });

    await agent
      .post(`${API}/boards/${board.id}/columns`)
      .send({ name: 'A2', afterColumnId: a.id })
      .expect(201);
    expect((await columnsOf(board.id)).map((c) => c.name)).toEqual(['A', 'A2', 'B']);

    for (const afterColumnId of [randomUUID(), gone.id]) {
      const res = await agent
        .post(`${API}/boards/${board.id}/columns`)
        .send({ name: 'X', afterColumnId });
      expect(res.status).toBe(422);
      expect(res.body).toEqual(validation({ afterColumnId: ['NOT_FOUND'] }));
    }
  });

  it('rejects a column name over 60 characters (or blank) with 422', async () => {
    const { board, agent } = await onBoard('MEMBER');
    for (const name of ['n'.repeat(61), '  ']) {
      const res = await agent.post(`${API}/boards/${board.id}/columns`).send({ name });
      expect(res.status).toBe(422);
      expect(res.body.error.details.fieldErrors.name).toBeDefined();
    }
    expect(await prisma.client.column.count()).toBe(0);
    await agent
      .post(`${API}/boards/${board.id}/columns`)
      .send({ name: 'n'.repeat(60) })
      .expect(201);
  });

  it('is 403 for a board Viewer', async () => {
    const { board, agent } = await onBoard('VIEWER');
    expect((await agent.post(`${API}/boards/${board.id}/columns`).send({ name: 'X' })).status).toBe(
      403,
    );
  });
});

describe('PATCH /columns/:cid', () => {
  it('renames and recategorizes: column.updated, updatedById = actor', async () => {
    const { board, user, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id, { name: 'Old' });

    const res = await agent
      .patch(`${API}/columns/${column.id}`)
      .send({ name: 'New', category: 'DONE' })
      .expect(200);

    expect(res.body).toEqual({
      id: column.id,
      name: 'New',
      position: column.position,
      category: 'DONE',
      boardVersion: '1',
    });
    const row = await prisma.client.column.findUniqueOrThrow({ where: { id: column.id } });
    expect(row.updatedById).toBe(user.id);
    expect((await activityOf(board.id)).map((a) => [a.type, a.data])).toEqual([
      [
        'column.updated',
        {
          columnId: column.id,
          name: 'New',
          changes: { name: { from: 'Old', to: 'New' }, category: { from: 'TODO', to: 'DONE' } },
        },
      ],
    ]);
    expect((await eventsOf(board.id)).map((e) => [e.type, e.payload])).toEqual([
      ['column.updated', toColumnDto(row)],
    ]);
  });

  it('reorders between the named neighbours (null = front / end): column.moved', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const [a, b, c] = [
      await createColumn(board.id, { name: 'A' }),
      await createColumn(board.id, { name: 'B' }),
      await createColumn(board.id, { name: 'C' }),
    ];
    const names = async () => (await columnsOf(board.id)).map((col) => col.name);
    const move = (id: string, body: object) =>
      agent.patch(`${API}/columns/${id}`).send(body).expect(200);

    await move(c.id, { afterColumnId: null });
    expect(await names()).toEqual(['C', 'A', 'B']);
    await move(c.id, { beforeColumnId: null });
    expect(await names()).toEqual(['A', 'B', 'C']);
    await move(a.id, { afterColumnId: b.id });
    expect(await names()).toEqual(['B', 'A', 'C']);
    await move(c.id, { beforeColumnId: b.id });
    expect(await names()).toEqual(['C', 'B', 'A']);
    await move(a.id, { afterColumnId: c.id, beforeColumnId: b.id });
    expect(await names()).toEqual(['C', 'A', 'B']);

    const activity = await activityOf(board.id);
    expect(activity.map((a) => a.type)).toEqual(Array(5).fill('column.moved'));
    expect(activity[0]!.data).toEqual({
      columnId: c.id,
      name: 'C',
      changes: { position: { from: c.position, to: expect.any(String) } },
    });
    const events = await eventsOf(board.id);
    expect(events.map((e) => e.type)).toEqual(Array(5).fill('column.updated'));
  });

  it('is 409 for neighbours that are not adjacent and 422 for an unknown neighbour', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const a = await createColumn(board.id, { name: 'A' });
    const b = await createColumn(board.id, { name: 'B' });
    const c = await createColumn(board.id, { name: 'C' });

    const stale = await agent
      .patch(`${API}/columns/${c.id}`)
      .send({ afterColumnId: b.id, beforeColumnId: a.id });
    expect(stale.status).toBe(409);
    for (const body of [{ afterColumnId: randomUUID() }, { afterColumnId: c.id }]) {
      const res = await agent.patch(`${API}/columns/${c.id}`).send(body);
      expect(res.status).toBe(422);
      expect(res.body).toEqual(validation({ afterColumnId: ['NOT_FOUND'] }));
    }
    expect(await activityOf(board.id)).toEqual([]);
  });

  it('rejects a long name, an empty patch and unknown fields with 422; 409 for an archived column', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id);
    for (const body of [{ name: 'n'.repeat(61) }, {}, { position: 'a0' }]) {
      expect((await agent.patch(`${API}/columns/${column.id}`).send(body)).status).toBe(422);
    }
    const gone = await createColumn(board.id, { archivedAt: new Date() });
    expect((await agent.patch(`${API}/columns/${gone.id}`).send({ name: 'X' })).status).toBe(409);
  });

  it('is 403 for a board Viewer and 404 for a missing column', async () => {
    const { board, agent } = await onBoard('VIEWER');
    const column = await createColumn(board.id);
    expect((await agent.patch(`${API}/columns/${column.id}`).send({ name: 'X' })).status).toBe(403);
    expect((await agent.patch(`${API}/columns/${randomUUID()}`).send({ name: 'X' })).status).toBe(
      404,
    );
  });
});

describe('POST /columns/:cid/archive and /restore', () => {
  it('Archiving a column archives its cards, and restoring brings both back.', async () => {
    const { board, agent } = await onBoard('ADMIN');
    const column = await createColumn(board.id, { name: 'Doing' });
    const other = await createColumn(board.id);
    const k1 = await createCard(column.id);
    const k2 = await createCard(column.id);
    const earlier = new Date('2026-01-01T00:00:00.000Z');
    const already = await createCard(column.id, { archivedAt: earlier });
    const elsewhere = await createCard(other.id);

    const archived = await agent.post(`${API}/columns/${column.id}/archive`).expect(200);
    expect(archived.body).toMatchObject({
      id: column.id,
      archivedAt: expect.any(String),
      boardVersion: '1',
    });
    const at = new Date(archived.body.archivedAt as string);
    const cards = async () =>
      Object.fromEntries(
        (await prisma.client.card.findMany({ where: { boardId: board.id } })).map((k) => [
          k.id,
          k.archivedAt?.toISOString() ?? null,
        ]),
      );
    expect(await cards()).toEqual({
      [k1.id]: at.toISOString(),
      [k2.id]: at.toISOString(),
      [already.id]: earlier.toISOString(),
      [elsewhere.id]: null,
    });
    expect((await columnsOf(board.id)).map((c) => c.id)).toEqual([other.id]);
    expect((await agent.post(`${API}/columns/${column.id}/archive`)).status).toBe(409);

    const restored = await agent.post(`${API}/columns/${column.id}/restore`).expect(200);
    expect(restored.body).toMatchObject({ id: column.id, archivedAt: null, boardVersion: '2' });
    expect(await cards()).toEqual({
      [k1.id]: null,
      [k2.id]: null,
      [already.id]: earlier.toISOString(),
      [elsewhere.id]: null,
    });
    expect((await columnsOf(board.id)).map((c) => c.id)).toEqual([column.id, other.id]);
    expect((await agent.post(`${API}/columns/${column.id}/restore`)).status).toBe(409);

    expect((await activityOf(board.id)).map((a) => [a.type, a.data])).toEqual([
      ['column.archived', { columnId: column.id, name: 'Doing', cardIds: [k1.id, k2.id] }],
      ['column.restored', { columnId: column.id, name: 'Doing', cardIds: [k1.id, k2.id] }],
    ]);
    expect((await eventsOf(board.id)).map((e) => e.type)).toEqual([
      'column.archived',
      'column.restored',
    ]);
  });

  it('sets archivedById and updatedById on the column and its cards', async () => {
    const { board, user, agent } = await onBoard('ADMIN');
    const column = await createColumn(board.id);
    const card = await createCard(column.id);
    await agent.post(`${API}/columns/${column.id}/archive`).expect(200);
    for (const row of [
      await prisma.client.column.findUniqueOrThrow({ where: { id: column.id } }),
      await prisma.client.card.findUniqueOrThrow({ where: { id: card.id } }),
    ]) {
      expect(row).toMatchObject({ archivedById: user.id, updatedById: user.id });
    }
  });

  it('restores a column to the end when a live column took its position meanwhile', async () => {
    const { board, agent } = await onBoard('ADMIN');
    await createColumn(board.id, { name: 'A', position: 'a0' });
    const gone = await createColumn(board.id, { name: 'Gone', position: 'a1' });
    await agent.post(`${API}/columns/${gone.id}/archive`).expect(200);
    await createColumn(board.id, { name: 'Taken', position: 'a1' });
    await createColumn(board.id, { name: 'Z', position: 'a2' });

    await agent.post(`${API}/columns/${gone.id}/restore`).expect(200);
    expect((await columnsOf(board.id)).map((c) => c.name)).toEqual(['A', 'Taken', 'Z', 'Gone']);
  });

  it('is 403 for a board Member', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id);
    expect((await agent.post(`${API}/columns/${column.id}/archive`)).status).toBe(403);
    expect((await agent.post(`${API}/columns/${column.id}/restore`)).status).toBe(403);
  });
});

const cardsIn = (columnId: string) =>
  prisma.client.card.findMany({ where: { columnId, archivedAt: null }, orderBy: POSITION_ORDER });

describe('POST /columns/:cid/cards', () => {
  it('takes the next card number and appends: 201, card.created activity and event', async () => {
    const { board, user, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id);
    const first = await createCard(column.id, { title: 'First' });

    const res = await agent.post(`${API}/columns/${column.id}/cards`).send({ title: ' Second ' });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const row = await prisma.client.card.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(res.body).toEqual({ ...toCardSummary(row), boardVersion: '1' });
    expect(row).toMatchObject({
      number: first.number + 1,
      title: 'Second',
      columnId: column.id,
      createdById: user.id,
      updatedById: user.id,
    });
    expect((await cardsIn(column.id)).map((k) => k.title)).toEqual(['First', 'Second']);
    expect(
      (await prisma.client.board.findUniqueOrThrow({ where: { id: board.id } })).nextCardNumber,
    ).toBe(first.number + 2);
    expect((await activityOf(board.id)).map((a) => [a.type, a.cardId, a.actorId, a.data])).toEqual([
      [
        'card.created',
        row.id,
        user.id,
        { number: row.number, title: 'Second', columnId: column.id },
      ],
    ]);
    expect((await eventsOf(board.id)).map((e) => [e.type, e.payload])).toEqual([
      ['card.created', toCardSummary(row)],
    ]);
  });

  it('inserts right after afterCardId; an unknown or archived one is 422', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id);
    const a = await createCard(column.id, { title: 'A' });
    await createCard(column.id, { title: 'B' });
    const gone = await createCard(column.id, { title: 'Gone', archivedAt: new Date() });

    await agent
      .post(`${API}/columns/${column.id}/cards`)
      .send({ title: 'A2', afterCardId: a.id })
      .expect(201);
    expect((await cardsIn(column.id)).map((k) => k.title)).toEqual(['A', 'A2', 'B']);

    for (const afterCardId of [randomUUID(), gone.id]) {
      const res = await agent
        .post(`${API}/columns/${column.id}/cards`)
        .send({ title: 'X', afterCardId });
      expect(res.status).toBe(422);
      expect(res.body).toEqual(validation({ afterCardId: ['NOT_FOUND'] }));
    }
  });

  it('rejects a card title over 200 characters (or blank) with 422', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id);
    for (const title of ['t'.repeat(201), '   ']) {
      const res = await agent.post(`${API}/columns/${column.id}/cards`).send({ title });
      expect(res.status).toBe(422);
      expect(res.body.error.details.fieldErrors.title).toBeDefined();
    }
    expect(await prisma.client.card.count()).toBe(0);
    await agent
      .post(`${API}/columns/${column.id}/cards`)
      .send({ title: 't'.repeat(200) })
      .expect(201);
  });

  it('is 409 in an archived column and 403 for a board Viewer', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const gone = await createColumn(board.id, { archivedAt: new Date() });
    expect((await agent.post(`${API}/columns/${gone.id}/cards`).send({ title: 'X' })).status).toBe(
      409,
    );
    const viewer = await onBoard('VIEWER');
    const column = await createColumn(viewer.board.id);
    expect(
      (await viewer.agent.post(`${API}/columns/${column.id}/cards`).send({ title: 'X' })).status,
    ).toBe(403);
  });

  it('numbers 20 concurrent creates 1..20 without gaps or duplicates', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        agent
          .post(`${API}/columns/${column.id}/cards`)
          .send({ title: `Card ${i}` })
          .then((r) => r),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(20).fill(201));
    expect(results.map((r) => (r.body as CardSummary).number).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
  });

  it('replays a repeated X-Client-Mutation-Id: one card, the same answer', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id);
    const cmid = randomUUID();
    const send = () =>
      agent
        .post(`${API}/columns/${column.id}/cards`)
        .set('X-Client-Mutation-Id', cmid)
        .send({ title: 'Once' });
    const first = await send();
    const second = await send();
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.body).toEqual(first.body);
    expect(await prisma.client.card.count()).toBe(1);
  });
});

describe('GET /cards/:id', () => {
  it('returns the card detail', async () => {
    const { board, agent } = await onBoard('VIEWER');
    const column = await createColumn(board.id);
    const card = await createCard(column.id, { title: 'Detail', priority: 'LOW' });

    const res = await agent.get(`${API}/cards/${card.id}`).expect(200);
    expect(res.body as CardDetail).toEqual({
      ...toCardSummary(card),
      boardId: board.id,
      description: null,
      startDate: null,
      completedAt: null,
      archivedAt: null,
      createdAt: card.createdAt.toISOString(),
      updatedAt: card.updatedAt.toISOString(),
    });
  });

  it('is 404 for a card on a board the caller cannot access, and for a missing card', async () => {
    const { board } = await onBoard('MEMBER');
    const card = await createCard((await createColumn(board.id)).id);
    const outsider = await memberOf('MEMBER', board.workspaceId);
    expect((await outsider.agent.get(`${API}/cards/${card.id}`)).status).toBe(404);
    expect((await outsider.agent.get(`${API}/cards/${randomUUID()}`)).status).toBe(404);
  });
});

describe('PATCH /cards/:id', () => {
  it('renames the card: card.updated, updatedById = actor', async () => {
    const { board, user, agent } = await onBoard('MEMBER');
    const card = await createCard((await createColumn(board.id)).id, { title: 'Old' });

    const res = await agent.patch(`${API}/cards/${card.id}`).send({ title: ' New ' }).expect(200);

    expect(res.body).toMatchObject({ id: card.id, title: 'New', boardVersion: '1' });
    const row = await prisma.client.card.findUniqueOrThrow({ where: { id: card.id } });
    expect(row).toMatchObject({ title: 'New', updatedById: user.id });
    expect((await activityOf(board.id)).map((a) => [a.type, a.cardId, a.data])).toEqual([
      [
        'card.updated',
        card.id,
        { number: card.number, title: 'New', changes: { title: { from: 'Old', to: 'New' } } },
      ],
    ]);
    expect((await eventsOf(board.id)).map((e) => [e.type, e.payload])).toEqual([
      ['card.updated', { cardId: card.id, fields: { title: 'New' } }],
    ]);
  });

  it('rejects a long title, an empty patch and unknown fields with 422; 409 when archived', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id);
    const card = await createCard(column.id);
    for (const body of [{ title: 't'.repeat(201) }, {}, { priority: 'HIGH' }]) {
      expect((await agent.patch(`${API}/cards/${card.id}`).send(body)).status).toBe(422);
    }
    const gone = await createCard(column.id, { archivedAt: new Date() });
    expect((await agent.patch(`${API}/cards/${gone.id}`).send({ title: 'X' })).status).toBe(409);
  });

  it('is 403 for a board Viewer', async () => {
    const { board, agent } = await onBoard('VIEWER');
    const card = await createCard((await createColumn(board.id)).id);
    expect((await agent.patch(`${API}/cards/${card.id}`).send({ title: 'X' })).status).toBe(403);
  });
});

describe('POST /cards/:id/archive and /restore', () => {
  it('archives and restores the card, one activity and one event each', async () => {
    const { board, user, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id);
    const card = await createCard(column.id, { title: 'Arch' });

    const archived = await agent.post(`${API}/cards/${card.id}/archive`).expect(200);
    expect(archived.body).toMatchObject({
      id: card.id,
      archivedAt: expect.any(String),
      boardVersion: '1',
    });
    expect(await prisma.client.card.findUniqueOrThrow({ where: { id: card.id } })).toMatchObject({
      archivedById: user.id,
      updatedById: user.id,
    });
    expect((await agent.post(`${API}/cards/${card.id}/archive`)).status).toBe(409);

    const restored = await agent.post(`${API}/cards/${card.id}/restore`).expect(200);
    expect(restored.body).toMatchObject({ archivedAt: null, boardVersion: '2' });
    expect((await cardsIn(column.id)).map((k) => k.id)).toEqual([card.id]);
    expect((await agent.post(`${API}/cards/${card.id}/restore`)).status).toBe(409);

    const data = { number: card.number, title: 'Arch' };
    expect((await activityOf(board.id)).map((a) => [a.type, a.cardId, a.data])).toEqual([
      ['card.archived', card.id, data],
      ['card.restored', card.id, data],
    ]);
    expect((await eventsOf(board.id)).map((e) => [e.type, e.payload])).toEqual([
      ['card.archived', { cardId: card.id }],
      ['card.restored', { cardId: card.id }],
    ]);
  });

  it('cannot restore a card into an archived column (409)', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id, { archivedAt: new Date() });
    const card = await createCard(column.id, { archivedAt: new Date() });
    expect((await agent.post(`${API}/cards/${card.id}/restore`)).status).toBe(409);
  });

  it('restores a card to the end of its column when a live card took its position', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const column = await createColumn(board.id);
    const gone = await createCard(column.id, {
      title: 'Gone',
      position: 'a0',
      archivedAt: new Date(),
    });
    await createCard(column.id, { title: 'Taken', position: 'a0' });
    await createCard(column.id, { title: 'Last', position: 'a1' });
    await agent.post(`${API}/cards/${gone.id}/restore`).expect(200);
    expect((await cardsIn(column.id)).map((k) => k.title)).toEqual(['Taken', 'Last', 'Gone']);
  });

  it('is 403 for a board Viewer', async () => {
    const { board, agent } = await onBoard('VIEWER');
    const card = await createCard((await createColumn(board.id)).id);
    expect((await agent.post(`${API}/cards/${card.id}/archive`)).status).toBe(403);
  });
});

describe('DELETE /cards/:id', () => {
  it('Permanently deleting a card requires the card to be archived first.', async () => {
    const { board, user, agent } = await onBoard('ADMIN');
    const column = await createColumn(board.id);
    const card = await createCard(column.id, { title: 'Doomed' });
    await agent.patch(`${API}/cards/${card.id}`).send({ title: 'Doomed!' }).expect(200);

    const live = await agent.delete(`${API}/cards/${card.id}`);
    expect(live.status).toBe(409);
    expect(live.body.error.code).toBe(ErrorCode.CONFLICT);
    expect(await prisma.client.card.count({ where: { id: card.id } })).toBe(1);

    await agent.post(`${API}/cards/${card.id}/archive`).expect(200);
    const res = await agent.delete(`${API}/cards/${card.id}`).expect(200);
    expect(res.body).toEqual({ boardVersion: '3' });
    expect(await prisma.client.card.count({ where: { id: card.id } })).toBe(0);

    // History stays readable: earlier rows lose the link, every row names the card.
    const activity = await activityOf(board.id);
    expect(activity.map((a) => [a.type, a.cardId, a.actorId])).toEqual([
      ['card.updated', null, user.id],
      ['card.archived', null, user.id],
      ['card.deleted', null, user.id],
    ]);
    expect(activity[2]!.data).toEqual({ cardId: card.id, number: card.number, title: 'Doomed!' });
    expect((await eventsOf(board.id)).at(-1)).toMatchObject({
      type: 'card.deleted',
      payload: { cardId: card.id },
      boardVersion: '3',
    });
    expect((await agent.delete(`${API}/cards/${card.id}`)).status).toBe(404);
  });

  it('is 403 for a board Member', async () => {
    const { board, agent } = await onBoard('MEMBER');
    const card = await createCard((await createColumn(board.id)).id, { archivedAt: new Date() });
    expect((await agent.delete(`${API}/cards/${card.id}`)).status).toBe(403);
  });
});

describe('an archived board', () => {
  it('is read-only: mutations answer 409 BOARD_ARCHIVED and change nothing; restore then works', async () => {
    const { board, admin, user, agent } = await onBoard('ADMIN');
    const column = await createColumn(board.id);
    const card = await createCard(column.id);
    await admin.agent.post(`${API}/boards/${board.id}/archive`).expect(200);
    const archived = {
      error: {
        code: ErrorCode.CONFLICT,
        message: expect.any(String) as unknown,
        details: { reason: 'BOARD_ARCHIVED' },
      },
    };

    const attempts = [
      () => agent.post(`${API}/boards/${board.id}/columns`).send({ name: 'X' }),
      () => agent.post(`${API}/columns/${column.id}/cards`).send({ title: 'X' }),
      () => agent.post(`${API}/cards/${card.id}/move`).send({ toColumnId: column.id }),
      () =>
        agent.put(`${API}/boards/${board.id}/members/${admin.user.id}`).send({ role: 'MEMBER' }),
    ];
    for (const attempt of attempts) {
      const res = await attempt();
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toEqual(archived);
    }
    expect((await prisma.client.board.findUniqueOrThrow({ where: { id: board.id } })).version).toBe(
      1n,
    );
    expect(await prisma.client.column.count({ where: { boardId: board.id } })).toBe(1);
    expect(await prisma.client.card.count({ where: { boardId: board.id } })).toBe(1);

    await agent.post(`${API}/boards/${board.id}/restore`).expect(200);
    for (const attempt of attempts) {
      const res = await attempt();
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    }
    expect(user.id).not.toBe(admin.user.id);
  });
});
