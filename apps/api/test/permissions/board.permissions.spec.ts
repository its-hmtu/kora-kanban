import type { BoardRole, WorkspaceRole } from '@kora/shared';
import type request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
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

/**
 * Constitution IV / contracts/permissions.md "Board permissions": every P1 row with a route gets,
 * for each effective board role, the case the table expects (✅ → the route succeeds, ❌ → 403
 * with the board untouched), and a non-member gets 404. Then the effective-role and role-ceiling
 * rules, end to end.
 */

const API = '/api/v1';
const ROLES: BoardRole[] = ['ADMIN', 'MEMBER', 'VIEWER'];

let prisma: PrismaService;

beforeAll(async () => {
  await createTestApp();
  prisma = await getPrisma();
});
beforeEach(resetDb);
afterAll(closeHarness);

interface Ctx {
  wid: string;
  bid: string;
  name: string;
  /** A live column, a second live one, and an archived one. */
  col: string;
  col2: string;
  archivedCol: string;
  /** A live card, an archived one (in `col`). */
  card: string;
  archivedCard: string;
  /** A workspace MEMBER with no board row, for the member-management actions. */
  other: { id: string };
}

/** A PRIVATE board administered by a workspace Member, with columns, cards and an extra member. */
async function setupBoard(): Promise<Ctx> {
  const creator = await createUser();
  const ws = await createWorkspace({ createdById: creator.id });
  await addMember(ws.id, creator.id, 'MEMBER');
  const board = await createBoard({ workspaceId: ws.id, createdById: creator.id });
  await addBoardMember(board.id, creator.id, 'ADMIN');
  const col = await createColumn(board.id);
  const col2 = await createColumn(board.id);
  const archivedCol = await createColumn(board.id, { archivedAt: new Date() });
  const card = await createCard(col.id);
  const archivedCard = await createCard(col.id, { archivedAt: new Date() });
  const other = await createUser();
  await addMember(ws.id, other.id, 'MEMBER');
  return {
    wid: ws.id,
    bid: board.id,
    name: board.name,
    col: col.id,
    col2: col2.id,
    archivedCol: archivedCol.id,
    card: card.id,
    archivedCard: archivedCard.id,
    other,
  };
}

interface Action {
  name: string;
  /** Status when the role holds the permission. */
  ok: number;
  /** Puts the board in the state the action needs (e.g. archived), before the snapshot. */
  prep?: (ctx: Ctx) => Promise<unknown>;
  run: (agent: request.Agent, ctx: Ctx) => request.Test;
}

interface Row {
  row: string;
  /** The board roles with ✅ in the table. */
  allowed: BoardRole[];
  actions: Action[];
}

const archiveBoard = (ctx: Ctx) =>
  prisma.client.board.update({ where: { id: ctx.bid }, data: { archivedAt: new Date() } });

const ROWS: Row[] = [
  {
    row: 'View the board, cards, comments, activity and reports',
    allowed: ROLES,
    actions: [
      { name: 'GET /boards/:bid', ok: 200, run: (a, c) => a.get(`${API}/boards/${c.bid}`) },
      {
        name: 'GET /boards/:bid/members',
        ok: 200,
        run: (a, c) => a.get(`${API}/boards/${c.bid}/members`),
      },
      {
        name: 'GET /boards/:bid/archive-items',
        ok: 200,
        run: (a, c) => a.get(`${API}/boards/${c.bid}/archive-items`),
      },
      { name: 'GET /cards/:id', ok: 200, run: (a, c) => a.get(`${API}/cards/${c.card}`) },
    ],
  },
  {
    row: 'Create, edit and move cards',
    allowed: ['ADMIN', 'MEMBER'],
    actions: [
      {
        name: 'POST /columns/:cid/cards',
        ok: 201,
        run: (a, c) => a.post(`${API}/columns/${c.col}/cards`).send({ title: 'New card' }),
      },
      {
        name: 'PATCH /cards/:id',
        ok: 200,
        run: (a, c) => a.patch(`${API}/cards/${c.card}`).send({ title: 'Edited' }),
      },
      {
        name: 'POST /cards/:id/move',
        ok: 200,
        run: (a, c) => a.post(`${API}/cards/${c.card}/move`).send({ toColumnId: c.col2 }),
      },
    ],
  },
  {
    row: 'Archive and restore cards',
    allowed: ['ADMIN', 'MEMBER'],
    actions: [
      {
        name: 'POST /cards/:id/archive',
        ok: 200,
        run: (a, c) => a.post(`${API}/cards/${c.card}/archive`),
      },
      {
        name: 'POST /cards/:id/restore',
        ok: 200,
        run: (a, c) => a.post(`${API}/cards/${c.archivedCard}/restore`),
      },
    ],
  },
  {
    row: 'Permanently delete cards',
    allowed: ['ADMIN'],
    actions: [
      {
        name: 'DELETE /cards/:id (archived)',
        ok: 200,
        run: (a, c) => a.delete(`${API}/cards/${c.archivedCard}`),
      },
    ],
  },
  {
    row: 'Create, rename and reorder columns',
    allowed: ['ADMIN', 'MEMBER'],
    actions: [
      {
        name: 'POST /boards/:bid/columns',
        ok: 201,
        run: (a, c) => a.post(`${API}/boards/${c.bid}/columns`).send({ name: 'Review' }),
      },
      {
        name: 'PATCH /columns/:cid {name}',
        ok: 200,
        run: (a, c) => a.patch(`${API}/columns/${c.col}`).send({ name: 'Renamed' }),
      },
      {
        name: 'PATCH /columns/:cid {afterColumnId}',
        ok: 200,
        run: (a, c) => a.patch(`${API}/columns/${c.col}`).send({ afterColumnId: c.col2 }),
      },
    ],
  },
  {
    row: 'Archive and restore columns',
    allowed: ['ADMIN'],
    actions: [
      {
        name: 'POST /columns/:cid/archive',
        ok: 200,
        run: (a, c) => a.post(`${API}/columns/${c.col2}/archive`),
      },
      {
        name: 'POST /columns/:cid/restore',
        ok: 200,
        run: (a, c) => a.post(`${API}/columns/${c.archivedCol}/restore`),
      },
    ],
  },
  {
    row: 'Board settings (name, visibility)',
    allowed: ['ADMIN'],
    actions: [
      {
        name: 'PATCH /boards/:bid {name}',
        ok: 200,
        run: (a, c) => a.patch(`${API}/boards/${c.bid}`).send({ name: 'Renamed board' }),
      },
      {
        name: 'PATCH /boards/:bid {visibility}',
        ok: 200,
        run: (a, c) => a.patch(`${API}/boards/${c.bid}`).send({ visibility: 'WORKSPACE' }),
      },
    ],
  },
  {
    row: 'Manage board members',
    allowed: ['ADMIN'],
    actions: [
      {
        name: 'PUT /boards/:bid/members/:uid',
        ok: 200,
        run: (a, c) =>
          a.put(`${API}/boards/${c.bid}/members/${c.other.id}`).send({ role: 'MEMBER' }),
      },
      {
        name: 'DELETE /boards/:bid/members/:uid',
        ok: 200,
        prep: (c) => addBoardMember(c.bid, c.other.id, 'MEMBER'),
        run: (a, c) => a.delete(`${API}/boards/${c.bid}/members/${c.other.id}`),
      },
    ],
  },
  {
    row: 'Archive, restore and permanently delete the board',
    allowed: ['ADMIN'],
    actions: [
      {
        name: 'POST /boards/:bid/archive',
        ok: 200,
        run: (a, c) => a.post(`${API}/boards/${c.bid}/archive`),
      },
      {
        name: 'POST /boards/:bid/restore',
        ok: 200,
        prep: archiveBoard,
        run: (a, c) => a.post(`${API}/boards/${c.bid}/restore`),
      },
      {
        name: 'DELETE /boards/:bid',
        ok: 204,
        run: (a, c) => a.delete(`${API}/boards/${c.bid}`).send({ confirm: c.name }),
      },
    ],
  },
];

/** What a refused action must leave exactly as it was. */
async function snapshot(ctx: Ctx) {
  const [boards, members, columns, cards] = await Promise.all([
    prisma.client.board.findMany({
      where: { id: ctx.bid },
      select: { id: true, name: true, visibility: true, archivedAt: true, version: true },
    }),
    prisma.client.boardMember.findMany({
      where: { boardId: ctx.bid },
      select: { userId: true, role: true },
      orderBy: { userId: 'asc' },
    }),
    prisma.client.column.findMany({
      where: { boardId: ctx.bid },
      select: { id: true, name: true, position: true, archivedAt: true },
      orderBy: { id: 'asc' },
    }),
    prisma.client.card.findMany({
      where: { boardId: ctx.bid },
      select: { id: true, title: true, columnId: true, position: true, archivedAt: true },
      orderBy: { id: 'asc' },
    }),
  ]);
  return { boards, members, columns, cards };
}

/** A workspace MEMBER holding `role` on the board (the table is by effective board role). */
async function actorWith(ctx: Ctx, role: BoardRole) {
  const actor = await createUser();
  await addMember(ctx.wid, actor.id, 'MEMBER');
  await addBoardMember(ctx.bid, actor.id, role);
  return actor;
}

describe.each(ROWS)('$row', ({ allowed, actions }) => {
  describe.each(actions)('$name', (action) => {
    it.each(ROLES)('%s', async (role) => {
      const ctx = await setupBoard();
      const actor = await actorWith(ctx, role);
      await action.prep?.(ctx);
      const before = await snapshot(ctx);

      const res = await action.run(await agentFor(actor), ctx);

      if (allowed.includes(role)) {
        expect(res.status, JSON.stringify(res.body)).toBe(action.ok);
        if (!action.name.startsWith('GET')) {
          expect(await snapshot(ctx), 'the action took effect').not.toEqual(before);
        }
      } else {
        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(await snapshot(ctx)).toEqual(before);
      }
    });

    it('non-member → 404, nothing changes', async () => {
      const ctx = await setupBoard();
      const outsider = await createUser();
      // A role elsewhere grants nothing here.
      await addMember((await createWorkspace()).id, outsider.id, 'OWNER');
      await action.prep?.(ctx);
      const before = await snapshot(ctx);

      const res = await action.run(await agentFor(outsider), ctx);

      expect(res.status).toBe(404);
      expect(await snapshot(ctx)).toEqual(before);
    });
  });
});

describe('effective board role', () => {
  /** A board of `visibility` where `actor` holds `workspaceRole` and no BoardMember row. */
  async function withoutRow(workspaceRole: WorkspaceRole, visibility: 'PRIVATE' | 'WORKSPACE') {
    const ctx = await setupBoard();
    await prisma.client.board.update({ where: { id: ctx.bid }, data: { visibility } });
    const actor = await createUser();
    await addMember(ctx.wid, actor.id, workspaceRole);
    return { ctx, actor, agent: await agentFor(actor) };
  }

  it.each(['OWNER', 'ADMIN'] as const)(
    'workspace %s is an implicit board ADMIN on a PRIVATE board without a row',
    async (workspaceRole) => {
      const { ctx, agent } = await withoutRow(workspaceRole, 'PRIVATE');

      expect((await agent.get(`${API}/boards/${ctx.bid}`)).status).toBe(200);
      const patch = await agent
        .patch(`${API}/boards/${ctx.bid}`)
        .send({ name: 'By workspace admin' });
      expect(patch.status, JSON.stringify(patch.body)).toBe(200);
      expect((await prisma.client.board.findUniqueOrThrow({ where: { id: ctx.bid } })).name).toBe(
        'By workspace admin',
      );
      const archive = await agent.post(`${API}/boards/${ctx.bid}/archive`);
      expect(archive.status, JSON.stringify(archive.body)).toBe(200);
    },
  );

  it('workspace ADMIN outranks an explicit VIEWER row', async () => {
    const { ctx, actor, agent } = await withoutRow('ADMIN', 'PRIVATE');
    await addBoardMember(ctx.bid, actor.id, 'VIEWER');

    const res = await agent.patch(`${API}/boards/${ctx.bid}`).send({ name: 'Still admin' });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it('a PRIVATE board is 404 to a workspace MEMBER who is not on it', async () => {
    const { ctx, agent } = await withoutRow('MEMBER', 'PRIVATE');
    const before = await snapshot(ctx);

    for (const res of [
      await agent.get(`${API}/boards/${ctx.bid}`),
      await agent.get(`${API}/cards/${ctx.card}`),
      await agent.patch(`${API}/boards/${ctx.bid}`).send({ name: 'Nope' }),
      await agent.post(`${API}/columns/${ctx.col}/cards`).send({ title: 'Nope' }),
    ]) {
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    }
    expect(await snapshot(ctx)).toEqual(before);
  });

  it('a WORKSPACE board defaults to MEMBER: can view and work on cards, not change settings', async () => {
    const { ctx, agent } = await withoutRow('MEMBER', 'WORKSPACE');

    expect((await agent.get(`${API}/boards/${ctx.bid}`)).status).toBe(200);
    const card = await agent.post(`${API}/columns/${ctx.col}/cards`).send({ title: 'Mine' });
    expect(card.status, JSON.stringify(card.body)).toBe(201);
    const before = await snapshot(ctx);
    const settings = await agent.patch(`${API}/boards/${ctx.bid}`).send({ name: 'Nope' });
    expect(settings.status).toBe(403);
    expect((await agent.delete(`${API}/cards/${ctx.archivedCard}`)).status).toBe(403);
    expect(await snapshot(ctx)).toEqual(before);
  });

  it('a WORKSPACE board: an explicit board role overrides the MEMBER default', async () => {
    const { ctx, actor, agent } = await withoutRow('MEMBER', 'WORKSPACE');
    await addBoardMember(ctx.bid, actor.id, 'VIEWER');

    expect((await agent.post(`${API}/columns/${ctx.col}/cards`).send({ title: 'No' })).status).toBe(
      403,
    );
    expect((await agent.get(`${API}/boards/${ctx.bid}`)).status).toBe(200);
  });

  it('a workspace VIEWER on a WORKSPACE board is a board VIEWER', async () => {
    const { ctx, agent } = await withoutRow('VIEWER', 'WORKSPACE');
    const before = await snapshot(ctx);

    expect((await agent.get(`${API}/boards/${ctx.bid}`)).status).toBe(200);
    const res = await agent.post(`${API}/columns/${ctx.col}/cards`).send({ title: 'No' });
    expect(res.status).toBe(403);
    expect(await snapshot(ctx)).toEqual(before);
  });

  it.each(['MEMBER', 'ADMIN'] as const)(
    'a workspace VIEWER holding a stored board %s row is capped at VIEWER',
    async (stored) => {
      const { ctx, actor, agent } = await withoutRow('VIEWER', 'PRIVATE');
      // The API refuses these roles (see the ceiling cases); a row can still predate a demotion.
      await addBoardMember(ctx.bid, actor.id, stored);
      const before = await snapshot(ctx);

      expect((await agent.get(`${API}/boards/${ctx.bid}`)).status).toBe(200);
      expect(
        (await agent.post(`${API}/columns/${ctx.col}/cards`).send({ title: 'No' })).status,
      ).toBe(403);
      expect((await agent.patch(`${API}/boards/${ctx.bid}`).send({ name: 'No' })).status).toBe(403);
      expect(await snapshot(ctx)).toEqual(before);
    },
  );

  it('a workspace MEMBER creates a PRIVATE board, then views it and changes its settings; a second MEMBER gets 404', async () => {
    const owner = await createUser();
    const ws = await createWorkspace({ createdById: owner.id });
    await addMember(ws.id, owner.id, 'OWNER');
    const creator = await createUser();
    await addMember(ws.id, creator.id, 'MEMBER');
    const second = await createUser();
    await addMember(ws.id, second.id, 'MEMBER');
    const mine = await agentFor(creator);

    const created = await mine
      .post(`${API}/workspaces/${ws.id}/boards`)
      .send({ name: 'Secret', visibility: 'PRIVATE' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bid = (created.body as { id: string }).id;

    expect((await mine.get(`${API}/boards/${bid}`)).status).toBe(200);
    const patch = await mine.patch(`${API}/boards/${bid}`).send({ name: 'Renamed secret' });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    expect((await prisma.client.board.findUniqueOrThrow({ where: { id: bid } })).name).toBe(
      'Renamed secret',
    );

    const theirs = await agentFor(second);
    expect((await theirs.get(`${API}/boards/${bid}`)).status).toBe(404);
    expect((await theirs.patch(`${API}/boards/${bid}`).send({ name: 'Nope' })).status).toBe(404);
  });
});

describe('role ceiling', () => {
  async function adminAndTarget(workspaceRole: WorkspaceRole) {
    const ctx = await setupBoard();
    const admin = await actorWith(ctx, 'ADMIN');
    const target = await createUser();
    await addMember(ctx.wid, target.id, workspaceRole);
    const put = async (role: BoardRole) =>
      (await agentFor(admin)).put(`${API}/boards/${ctx.bid}/members/${target.id}`).send({ role });
    const stored = async () =>
      prisma.client.boardMember.findUnique({
        where: { boardId_userId: { boardId: ctx.bid, userId: target.id } },
      });
    return { put, stored };
  }

  it('a workspace MEMBER can be made board ADMIN', async () => {
    const { put, stored } = await adminAndTarget('MEMBER');

    const res = await put('ADMIN');

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await stored())?.role).toBe('ADMIN');
  });

  it.each(['MEMBER', 'ADMIN'] as const)(
    'a workspace VIEWER cannot be made board %s: 422',
    async (role) => {
      const { put, stored } = await adminAndTarget('VIEWER');

      const res = await put(role);

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(await stored()).toBeNull();
    },
  );

  it('a workspace VIEWER can be made board VIEWER', async () => {
    const { put, stored } = await adminAndTarget('VIEWER');

    const res = await put('VIEWER');

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await stored())?.role).toBe('VIEWER');
  });
});

describe('rows without a route yet', () => {
  it.todo('Watch cards and get notifications (Phase 8, US6)');
  it.todo('Comment (Phase 6, US4)');
  it.todo('Manage labels (Phase 6, US4)');
  it.todo('Checklists, attachments, assignees and labels on cards (Phase 6, US4)');
});
