import { randomUUID } from 'node:crypto';
import {
  boardEventEnvelope,
  ErrorCode,
  type BoardDto,
  type BoardSnapshot,
  type WorkspaceRole,
} from '@kora/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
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
    const c2 = await createColumn(board.id, { name: 'Second', category: 'DONE', position: 'a0' });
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
      { id: c2.id, name: 'Second', position: 'a0', category: 'DONE' },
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
