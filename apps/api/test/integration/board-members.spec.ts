import { randomUUID } from 'node:crypto';
import { boardEventEnvelope, ErrorCode, type BoardRole, type WorkspaceRole } from '@kora/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import { deleteBoardMemberships } from '../../src/modules/boards/board-member-cleanup';
import { WorkspacesService } from '../../src/modules/workspaces/workspaces.service';
import { waitForLockWaiter } from '../setup/db-locks';
import {
  addBoardMember,
  addMember,
  createBoard,
  createUser,
  createWorkspace,
} from '../setup/factories';
import { agentFor, closeHarness, createTestApp, getPrisma, resetDb } from '../setup/test-app';

const API = '/api/v1';

let prisma: PrismaService;
let workspaces: WorkspacesService;

beforeAll(async () => {
  workspaces = (await createTestApp()).get(WorkspacesService);
  prisma = await getPrisma();
});
beforeEach(resetDb);
afterAll(closeHarness);

const validation = (fieldErrors: Record<string, string[]>) => ({
  error: {
    code: ErrorCode.VALIDATION,
    message: expect.any(String) as unknown,
    details: { fieldErrors },
  },
});

/** A board whose admin (workspace MEMBER, board ADMIN) acts. */
async function setup(visibility: 'PRIVATE' | 'WORKSPACE' = 'PRIVATE') {
  const ws = await createWorkspace();
  const admin = await createUser({ name: 'Ada' });
  await addMember(ws.id, admin.id, 'MEMBER');
  const board = await createBoard({ workspaceId: ws.id, createdById: admin.id, visibility });
  await addBoardMember(board.id, admin.id, 'ADMIN');
  return { wid: ws.id, board, admin, agent: await agentFor(admin) };
}

async function workspaceUser(wid: string, role: WorkspaceRole, name?: string) {
  const user = await createUser(name ? { name } : {});
  await addMember(wid, user.id, role);
  return user;
}

const roleOf = async (boardId: string, userId: string): Promise<BoardRole | null> =>
  (await prisma.client.boardMember.findUnique({ where: { boardId_userId: { boardId, userId } } }))
    ?.role ?? null;

const events = async (boardId: string) =>
  (await prisma.client.outboxEvent.findMany({ where: { boardId }, orderBy: { id: 'asc' } })).map(
    (e) => boardEventEnvelope.parse(e.payload),
  );

describe('GET /boards/:bid/members', () => {
  it('lists explicit members and the implicit workspace Owners and Admins, sorted by name', async () => {
    const { wid, board, admin, agent } = await setup();
    const owner = await workspaceUser(wid, 'OWNER', 'Olga');
    const wsAdmin = await workspaceUser(wid, 'ADMIN', 'Bob');
    await addBoardMember(board.id, wsAdmin.id, 'VIEWER');
    const viewer = await workspaceUser(wid, 'VIEWER', 'Vic');
    await addBoardMember(board.id, viewer.id, 'VIEWER');
    await workspaceUser(wid, 'MEMBER', 'Not on the board');
    const gone = await createUser({ name: 'Gone', deletedAt: new Date() });
    await addMember(wid, gone.id, 'MEMBER');
    await addBoardMember(board.id, gone.id, 'MEMBER');

    const res = await agent.get(`${API}/boards/${board.id}/members`).expect(200);
    expect(res.body).toEqual([
      { userId: admin.id, name: 'Ada', avatarUrl: null, role: 'ADMIN', implicit: false },
      { userId: wsAdmin.id, name: 'Bob', avatarUrl: null, role: 'ADMIN', implicit: false },
      { userId: owner.id, name: 'Olga', avatarUrl: null, role: 'ADMIN', implicit: true },
      { userId: viewer.id, name: 'Vic', avatarUrl: null, role: 'VIEWER', implicit: false },
    ]);
  });
});

describe('PUT /boards/:bid/members/:uid', () => {
  it('gives a workspace member a board role, recording board.member_updated and member.changed', async () => {
    const { wid, board, agent } = await setup();
    const target = await workspaceUser(wid, 'MEMBER', 'Max');

    const res = await agent
      .put(`${API}/boards/${board.id}/members/${target.id}`)
      .send({ role: 'MEMBER' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      userId: target.id,
      name: 'Max',
      avatarUrl: null,
      role: 'MEMBER',
      implicit: false,
      boardVersion: '1',
    });
    await agent
      .put(`${API}/boards/${board.id}/members/${target.id}`)
      .send({ role: 'ADMIN' })
      .expect(200);
    expect(await roleOf(board.id, target.id)).toBe('ADMIN');

    const activity = await prisma.client.activityEvent.findMany({
      where: { boardId: board.id },
      orderBy: { boardVersion: 'asc' },
    });
    expect(activity.map((a) => [a.type, a.data])).toEqual([
      ['board.member_updated', { userId: target.id, role: 'MEMBER', previousRole: null }],
      ['board.member_updated', { userId: target.id, role: 'ADMIN', previousRole: 'MEMBER' }],
    ]);
    expect((await events(board.id)).map((e) => [e.type, e.payload])).toEqual([
      ['member.changed', { userId: target.id, role: 'MEMBER' }],
      ['member.changed', { userId: target.id, role: 'ADMIN' }],
    ]);
  });

  it('enforces the role ceiling: a workspace Viewer gets at most VIEWER (422 above it)', async () => {
    const { wid, board, agent } = await setup();
    const viewer = await workspaceUser(wid, 'VIEWER');
    for (const role of ['ADMIN', 'MEMBER']) {
      const res = await agent.put(`${API}/boards/${board.id}/members/${viewer.id}`).send({ role });
      expect(res.status).toBe(422);
      expect(res.body).toEqual(validation({ role: ['ROLE_ABOVE_CEILING'] }));
    }
    expect(await roleOf(board.id, viewer.id)).toBeNull();
    await agent
      .put(`${API}/boards/${board.id}/members/${viewer.id}`)
      .send({ role: 'VIEWER' })
      .expect(200);
  });

  it('lets workspace Members, Admins and Owners be given ADMIN', async () => {
    const { wid, board, agent } = await setup();
    for (const role of ['MEMBER', 'ADMIN', 'OWNER'] as const) {
      const user = await workspaceUser(wid, role);
      await agent
        .put(`${API}/boards/${board.id}/members/${user.id}`)
        .send({ role: 'ADMIN' })
        .expect(200);
      expect(await roleOf(board.id, user.id)).toBe('ADMIN');
    }
  });

  it('rejects a user who is not an active member of the workspace with 422', async () => {
    const { board, agent } = await setup();
    const outsider = await createUser();
    await addMember((await createWorkspace()).id, outsider.id, 'OWNER');
    const deleted = await createUser({ deletedAt: new Date() });
    await addMember(board.workspaceId, deleted.id, 'MEMBER');
    for (const uid of [outsider.id, deleted.id, randomUUID(), 'not-a-uuid']) {
      const res = await agent
        .put(`${API}/boards/${board.id}/members/${uid}`)
        .send({ role: 'VIEWER' });
      expect(res.status).toBe(422);
      expect(res.body).toEqual(validation({ userId: ['NOT_WORKSPACE_MEMBER'] }));
    }
    expect(await prisma.client.boardMember.count({ where: { boardId: board.id } })).toBe(1);
    expect((await prisma.client.board.findUniqueOrThrow({ where: { id: board.id } })).version).toBe(
      0n,
    );
  });

  it('rejects an invalid role with 422', async () => {
    const { wid, board, agent } = await setup();
    const target = await workspaceUser(wid, 'MEMBER');
    expect(
      (await agent.put(`${API}/boards/${board.id}/members/${target.id}`).send({ role: 'OWNER' }))
        .status,
    ).toBe(422);
  });

  it('is 403 for a board Member and 404 for a workspace member without access', async () => {
    const { wid, board } = await setup();
    const member = await workspaceUser(wid, 'MEMBER');
    await addBoardMember(board.id, member.id, 'MEMBER');
    const target = await workspaceUser(wid, 'MEMBER');
    const put = async (actor: { id: string }) =>
      (await agentFor(actor))
        .put(`${API}/boards/${board.id}/members/${target.id}`)
        .send({ role: 'VIEWER' });
    expect((await put(member)).status).toBe(403);
    expect((await put(await workspaceUser(wid, 'MEMBER'))).status).toBe(404);
    expect(await roleOf(board.id, target.id)).toBeNull();
  });

  it("does not deadlock with the actor's DELETE /me when the target is a workspace Owner (no clientMutationId)", async () => {
    const { wid, board, admin, agent } = await setup();
    const owner = await workspaceUser(wid, 'OWNER');
    let release!: () => void;
    let ready!: () => void;
    const isLocked = new Promise<void>((resolve) => (ready = resolve));
    // DELETE /me's order: the User row FOR UPDATE, then every Owner row of the user's workspaces.
    const deleteMe = prisma.client.$transaction(async (t) => {
      await t.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${admin.id}::uuid FOR UPDATE`;
      ready();
      await new Promise<void>((resolve) => (release = resolve));
      await workspaces.lockSoleOwnedWorkspaces(t, admin.id);
    });
    await isLocked;
    const pending = agent
      .put(`${API}/boards/${board.id}/members/${owner.id}`)
      .send({ role: 'ADMIN' })
      .then((r) => r);
    await waitForLockWaiter(1, '%');
    release();
    await deleteMe;
    const res = await pending;
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await roleOf(board.id, owner.id)).toBe('ADMIN');
  });

  it('waits for a concurrent removal of the target from the workspace, then refuses (422)', async () => {
    const { wid, board, agent } = await setup();
    const target = await workspaceUser(wid, 'MEMBER');
    let release!: () => void;
    let ready!: () => void;
    const isLocked = new Promise<void>((resolve) => (ready = resolve));
    const removal = prisma.client.$transaction(async (t) => {
      await t.$queryRaw`
        SELECT 1 FROM "WorkspaceMember"
        WHERE "workspaceId" = ${wid}::uuid AND "userId" = ${target.id}::uuid FOR UPDATE`;
      await t.workspaceMember.delete({
        where: { workspaceId_userId: { workspaceId: wid, userId: target.id } },
      });
      ready();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await isLocked;
    const pending = agent
      .put(`${API}/boards/${board.id}/members/${target.id}`)
      .send({ role: 'MEMBER' })
      .then((r) => r);
    await waitForLockWaiter(1, '%"WorkspaceMember"%');
    release();
    await removal;
    const res = await pending;
    expect(res.status).toBe(422);
    expect(await roleOf(board.id, target.id)).toBeNull();
  });

  it('waits for a concurrent demotion to Viewer, then applies the new ceiling (422)', async () => {
    const { wid, board, agent } = await setup();
    const target = await workspaceUser(wid, 'MEMBER');
    let release!: () => void;
    let ready!: () => void;
    const isLocked = new Promise<void>((resolve) => (ready = resolve));
    const demotion = prisma.client.$transaction(async (t) => {
      await t.$queryRaw`
        SELECT 1 FROM "WorkspaceMember"
        WHERE "workspaceId" = ${wid}::uuid AND "userId" = ${target.id}::uuid FOR UPDATE`;
      await t.workspaceMember.update({
        where: { workspaceId_userId: { workspaceId: wid, userId: target.id } },
        data: { role: 'VIEWER' },
      });
      ready();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await isLocked;
    const pending = agent
      .put(`${API}/boards/${board.id}/members/${target.id}`)
      .send({ role: 'ADMIN' })
      .then((r) => r);
    await waitForLockWaiter(1, '%"WorkspaceMember"%');
    release();
    await demotion;
    const res = await pending;
    expect(res.status).toBe(422);
    expect(res.body).toEqual(validation({ role: ['ROLE_ABOVE_CEILING'] }));
  });
});

describe('DELETE /boards/:bid/members/:uid', () => {
  it('removes the explicit role, recording board.member_removed; member.changed carries the role left', async () => {
    const { wid, board, agent } = await setup('WORKSPACE');
    const member = await workspaceUser(wid, 'MEMBER');
    await addBoardMember(board.id, member.id, 'ADMIN');
    const other = await workspaceUser(wid, 'MEMBER');
    await addBoardMember(board.id, other.id, 'MEMBER');

    const res = await agent.delete(`${API}/boards/${board.id}/members/${member.id}`).expect(200);
    expect(res.body).toEqual({ boardVersion: '1' });
    expect(await roleOf(board.id, member.id)).toBeNull();
    await prisma.client.board.update({ where: { id: board.id }, data: { visibility: 'PRIVATE' } });
    await agent.delete(`${API}/boards/${board.id}/members/${other.id}`).expect(200);

    const activity = await prisma.client.activityEvent.findMany({
      where: { boardId: board.id },
      orderBy: { boardVersion: 'asc' },
    });
    expect(activity.map((a) => [a.type, a.data])).toEqual([
      ['board.member_removed', { userId: member.id, previousRole: 'ADMIN' }],
      ['board.member_removed', { userId: other.id, previousRole: 'MEMBER' }],
    ]);
    // WORKSPACE board: a workspace Member keeps MEMBER; PRIVATE board: access is gone.
    expect((await events(board.id)).map((e) => e.payload)).toEqual([
      { userId: member.id, role: 'MEMBER' },
      { userId: other.id, role: null },
    ]);
  });

  it('does not deadlock with the remover deleting their account at the same time', async () => {
    const { board, admin, agent } = await setup();
    let release!: () => void;
    let ready!: () => void;
    const isLocked = new Promise<void>((resolve) => (ready = resolve));
    // DELETE /me's order: the User row FOR UPDATE, then (after the member rows) the board roles.
    const deleteMe = prisma.client.$transaction(async (t) => {
      await t.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${admin.id}::uuid FOR UPDATE`;
      ready();
      await new Promise<void>((resolve) => (release = resolve));
      await deleteBoardMemberships(t, admin.id);
    });
    await isLocked;
    const pending = agent.delete(`${API}/boards/${board.id}/members/${admin.id}`).then((r) => r);
    await waitForLockWaiter(1, '%');
    release();
    await deleteMe;
    expect((await pending).status).toBe(404);
    expect(await roleOf(board.id, admin.id)).toBeNull();
  });

  it('is 404 when the user has no explicit board role', async () => {
    const { wid, board, agent } = await setup();
    const target = await workspaceUser(wid, 'OWNER');
    expect((await agent.delete(`${API}/boards/${board.id}/members/${target.id}`)).status).toBe(404);
    expect((await agent.delete(`${API}/boards/${board.id}/members/not-a-uuid`)).status).toBe(404);
    expect((await prisma.client.board.findUniqueOrThrow({ where: { id: board.id } })).version).toBe(
      0n,
    );
  });

  it('is 403 for a board Member', async () => {
    const { wid, board, admin } = await setup();
    const member = await workspaceUser(wid, 'MEMBER');
    await addBoardMember(board.id, member.id, 'MEMBER');
    expect(
      (await (await agentFor(member)).delete(`${API}/boards/${board.id}/members/${admin.id}`))
        .status,
    ).toBe(403);
    expect(await roleOf(board.id, admin.id)).toBe('ADMIN');
  });
});
