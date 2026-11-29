import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ErrorCode, type WorkspaceRole } from '@kora/shared';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import { AuthService } from '../../src/modules/auth/auth.service';
import {
  WORKSPACE_ACCESS_CHANGED_EVENT,
  WorkspaceAccessChangedEvent,
} from '../../src/modules/workspaces/workspace-access-changed.event';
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

let app: NestExpressApplication;
let prisma: PrismaService;

beforeAll(async () => {
  app = await createTestApp();
  prisma = await getPrisma();
});
beforeEach(resetDb);
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(closeHarness);

const validation = (fieldErrors: Record<string, string[]>) => ({
  error: {
    code: ErrorCode.VALIDATION,
    message: expect.any(String) as unknown,
    details: { fieldErrors },
  },
});

/** A workspace with `user` as a member of the given role. */
async function workspaceWith(userId: string, role: WorkspaceRole, name?: string) {
  const ws = await createWorkspace(name ? { name } : {});
  await addMember(ws.id, userId, role);
  return ws;
}

function captureAccessChanges(): { events: WorkspaceAccessChangedEvent[]; stop: () => void } {
  const events: WorkspaceAccessChangedEvent[] = [];
  const listener = (event: WorkspaceAccessChangedEvent) => events.push(event);
  const emitter = app.get(EventEmitter2);
  emitter.on(WORKSPACE_ACCESS_CHANGED_EVENT, listener);
  return { events, stop: () => emitter.off(WORKSPACE_ACCESS_CHANGED_EVENT, listener) };
}

describe('POST /workspaces', () => {
  it('creates the workspace and the creator becomes OWNER', async () => {
    const user = await createUser();
    const res = await (await agentFor(user)).post(`${API}/workspaces`).send({ name: '  Acme  ' });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.any(String) as unknown,
      name: 'Acme',
      slug: 'acme',
      role: 'OWNER',
      createdAt: expect.any(String) as unknown,
      memberCount: 1,
    });
    const id = (res.body as { id: string }).id;
    const ws = await prisma.client.workspace.findUniqueOrThrow({
      where: { id },
      include: { members: true },
    });
    expect(ws.createdById).toBe(user.id);
    expect(ws.members).toEqual([expect.objectContaining({ userId: user.id, role: 'OWNER' })]);
  });

  it('adds a random suffix when the slug is taken', async () => {
    await createWorkspace({ slug: 'acme' });
    const agent = await agentFor(await createUser());
    const first = await agent.post(`${API}/workspaces`).send({ name: 'Acme' }).expect(201);
    const second = await agent.post(`${API}/workspaces`).send({ name: 'ACME!' }).expect(201);
    expect(first.body.slug).toMatch(/^acme-[a-z0-9]{4}$/);
    expect(second.body.slug).toMatch(/^acme-[a-z0-9]{4}$/);
    expect(second.body.slug).not.toBe(first.body.slug);
    expect(await prisma.client.workspace.count()).toBe(3);
    expect(await prisma.client.workspaceMember.count()).toBe(2);
  });

  it('slugs names without usable characters as "workspace"', async () => {
    const res = await (
      await agentFor(await createUser())
    )
      .post(`${API}/workspaces`)
      .send({ name: '看板' })
      .expect(201);
    expect(res.body).toMatchObject({ name: '看板', slug: 'workspace' });
  });

  it('rejects an invalid name with 422 and creates nothing', async () => {
    const agent = await agentFor(await createUser());
    const res = await agent.post(`${API}/workspaces`).send({ name: '   ' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe(ErrorCode.VALIDATION);
    expect(await prisma.client.workspace.count()).toBe(0);
  });

  it('requires the CSRF token and a session', async () => {
    const agent = await agentFor(await createUser());
    expect(
      (await agent.post(`${API}/workspaces`).unset('X-CSRF-Token').send({ name: 'X' })).status,
    ).toBe(403);
    expect(
      (await request(app.getHttpServer()).post(`${API}/workspaces`).send({ name: 'X' })).status,
    ).toBe(401);
    expect(await prisma.client.workspace.count()).toBe(0);
  });
});

describe('GET /workspaces', () => {
  it('lists only my workspaces, sorted by name, with my role', async () => {
    const user = await createUser();
    const b = await workspaceWith(user.id, 'VIEWER', 'Beta');
    const a = await workspaceWith(user.id, 'OWNER', 'alpha');
    await createWorkspace({ name: 'Not mine' });

    const res = await (await agentFor(user)).get(`${API}/workspaces`).expect(200);
    expect(res.body).toEqual([
      { id: a.id, name: 'alpha', slug: a.slug, role: 'OWNER' },
      { id: b.id, name: 'Beta', slug: b.slug, role: 'VIEWER' },
    ]);
  });

  it('requires a session', async () => {
    expect((await request(app.getHttpServer()).get(`${API}/workspaces`)).status).toBe(401);
  });
});

describe('GET /workspaces/:wid', () => {
  it('returns the detail with my role and the member count', async () => {
    const user = await createUser();
    const ws = await workspaceWith(user.id, 'VIEWER', 'Acme');
    await addMember(ws.id, (await createUser()).id, 'OWNER');

    const res = await (await agentFor(user)).get(`${API}/workspaces/${ws.id}`).expect(200);
    expect(res.body).toEqual({
      id: ws.id,
      name: 'Acme',
      slug: ws.slug,
      role: 'VIEWER',
      createdAt: ws.createdAt.toISOString(),
      memberCount: 2,
    });
  });

  it('is 404 for a non-member and for an unknown id', async () => {
    const agent = await agentFor(await createUser());
    const ws = await createWorkspace();
    expect((await agent.get(`${API}/workspaces/${ws.id}`)).status).toBe(404);
    expect((await agent.get(`${API}/workspaces/${randomUUID()}`)).status).toBe(404);
  });
});

describe('PATCH /workspaces/:wid', () => {
  it('lets an Admin rename; the slug stays the same', async () => {
    const user = await createUser();
    const ws = await workspaceWith(user.id, 'ADMIN', 'Old name');

    const res = await (
      await agentFor(user)
    )
      .patch(`${API}/workspaces/${ws.id}`)
      .send({ name: 'New name' })
      .expect(200);
    expect(res.body).toMatchObject({ id: ws.id, name: 'New name', slug: ws.slug, role: 'ADMIN' });
    const row = await prisma.client.workspace.findUniqueOrThrow({ where: { id: ws.id } });
    expect(row).toMatchObject({ name: 'New name', slug: ws.slug });
  });

  it('forbids a Member (403) and rejects an invalid body (422)', async () => {
    const member = await createUser();
    const admin = await createUser();
    const ws = await workspaceWith(member.id, 'MEMBER', 'Keep');
    await addMember(ws.id, admin.id, 'ADMIN');

    expect(
      (await (await agentFor(member)).patch(`${API}/workspaces/${ws.id}`).send({ name: 'X' }))
        .status,
    ).toBe(403);
    const adminAgent = await agentFor(admin);
    expect((await adminAgent.patch(`${API}/workspaces/${ws.id}`).send({ name: '' })).status).toBe(
      422,
    );
    expect(
      (await adminAgent.patch(`${API}/workspaces/${ws.id}`).send({ name: 'Y', slug: 'y' })).status,
    ).toBe(422);
    expect((await prisma.client.workspace.findUniqueOrThrow({ where: { id: ws.id } })).name).toBe(
      'Keep',
    );
  });
});

describe('DELETE /workspaces/:wid', () => {
  it('hard-deletes the workspace when an Owner confirms the exact name', async () => {
    const owner = await createUser();
    const member = await createUser();
    const ws = await workspaceWith(owner.id, 'OWNER', 'Acme');
    await addMember(ws.id, member.id, 'MEMBER');

    const { events, stop } = captureAccessChanges();
    try {
      await (
        await agentFor(owner)
      )
        .delete(`${API}/workspaces/${ws.id}`)
        .send({ confirm: 'Acme' })
        .expect(204);
    } finally {
      stop();
    }
    expect(await prisma.client.workspace.count({ where: { id: ws.id } })).toBe(0);
    expect(await prisma.client.workspaceMember.count({ where: { workspaceId: ws.id } })).toBe(0);
    expect(events).toHaveLength(2);
    expect(events).toEqual(
      expect.arrayContaining([
        new WorkspaceAccessChangedEvent({ workspaceId: ws.id, userId: owner.id }),
        new WorkspaceAccessChangedEvent({ workspaceId: ws.id, userId: member.id }),
      ]),
    );
  });

  it('rejects a confirm that is not exactly the name (422 CONFIRM_MISMATCH)', async () => {
    const owner = await createUser();
    const ws = await workspaceWith(owner.id, 'OWNER', 'Acme');
    const agent = await agentFor(owner);

    for (const confirm of ['acme', 'Acme ', 'Other']) {
      const res = await agent.delete(`${API}/workspaces/${ws.id}`).send({ confirm });
      expect(res.status).toBe(422);
      expect(res.body).toEqual(validation({ confirm: ['CONFIRM_MISMATCH'] }));
    }
    const missing = await agent.delete(`${API}/workspaces/${ws.id}`).send({});
    expect(missing.status).toBe(422);
    expect(await prisma.client.workspace.count({ where: { id: ws.id } })).toBe(1);
  });

  it('is Owner-only: an Admin gets 403', async () => {
    const admin = await createUser();
    const ws = await workspaceWith(admin.id, 'ADMIN', 'Acme');
    const res = await (
      await agentFor(admin)
    )
      .delete(`${API}/workspaces/${ws.id}`)
      .send({ confirm: 'Acme' });
    expect(res.status).toBe(403);
    expect(await prisma.client.workspace.count({ where: { id: ws.id } })).toBe(1);
  });
});

describe('DELETE /me (sole Owner)', () => {
  const isDeleted = async (userId: string) =>
    (await prisma.client.user.findUniqueOrThrow({ where: { id: userId } })).deletedAt !== null;

  it('is blocked for a sole Owner with 409 LAST_OWNER listing the workspaces', async () => {
    const user = await createUser();
    const solo = await workspaceWith(user.id, 'OWNER', 'Solo');
    const shared = await workspaceWith(user.id, 'OWNER', 'Shared');
    await addMember(shared.id, (await createUser()).id, 'OWNER');
    const alsoSolo = await workspaceWith(user.id, 'OWNER', 'Also solo');
    // Other members do not count: only another Owner would keep the workspace owned.
    await addMember(alsoSolo.id, (await createUser()).id, 'ADMIN');
    await workspaceWith(user.id, 'MEMBER', 'Just a member');

    const agent = await agentFor(user);
    const res = await agent.delete(`${API}/me`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: {
        code: ErrorCode.LAST_OWNER,
        message: expect.any(String) as unknown,
        details: {
          workspaces: [
            { id: alsoSolo.id, name: 'Also solo' },
            { id: solo.id, name: 'Solo' },
          ],
        },
      },
    });
    expect(await isDeleted(user.id)).toBe(false);
    expect((await agent.get(`${API}/me`)).status).toBe(200);
  });

  it('is allowed when every owned workspace has another active Owner', async () => {
    const user = await createUser();
    const ws = await workspaceWith(user.id, 'OWNER');
    await addMember(ws.id, (await createUser()).id, 'OWNER');
    await (await agentFor(user)).delete(`${API}/me`).expect(204);
    expect(await isDeleted(user.id)).toBe(true);
  });

  it('does not count a deleted user as the other Owner', async () => {
    const user = await createUser();
    const ws = await workspaceWith(user.id, 'OWNER', 'Acme');
    await addMember(ws.id, (await createUser({ deletedAt: new Date() })).id, 'OWNER');
    const res = await (await agentFor(user)).delete(`${API}/me`);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ workspaces: [{ id: ws.id, name: 'Acme' }] });
  });

  it('waits for locked Owner rows and re-checks after a concurrent change', async () => {
    const user = await createUser();
    const other = await createUser();
    const ws = await workspaceWith(user.id, 'OWNER', 'Acme');
    await addMember(ws.id, other.id, 'OWNER');
    const agent = await agentFor(user);

    let pending: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // A concurrent operation holds the Owner rows while it removes the other Owner.
        await tx.$queryRaw`SELECT 1 FROM "WorkspaceMember" WHERE "workspaceId" = ${ws.id}::uuid FOR UPDATE`;
        await tx.user.update({ where: { id: other.id }, data: { deletedAt: new Date() } });
        pending = agent.delete(`${API}/me`).then((r) => r);
        await waitForLockWaiter();
      },
      { timeout: 15_000 },
    );
    const res = await pending!;
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe(ErrorCode.LAST_OWNER);
    expect(await isDeleted(user.id)).toBe(false);
  });

  it('lets only one of two co-Owners deleting at once succeed', async () => {
    const a = await createUser();
    const b = await createUser();
    const ws = await workspaceWith(a.id, 'OWNER');
    await addMember(ws.id, b.id, 'OWNER');
    const [agentA, agentB] = await Promise.all([agentFor(a), agentFor(b)]);

    const statuses = (
      await Promise.all([agentA.delete(`${API}/me`), agentB.delete(`${API}/me`)])
    ).map((r) => r.status);
    expect(statuses.sort()).toEqual([204, 409]);
    expect([await isDeleted(a.id), await isDeleted(b.id)].filter(Boolean)).toHaveLength(1);
  });
});

describe('DELETE /me (memberships)', () => {
  it('removes every membership of the deleted user and emits an access change per workspace', async () => {
    const user = await createUser();
    const owned = await workspaceWith(user.id, 'OWNER', 'Owned');
    const coOwner = await createUser();
    await addMember(owned.id, coOwner.id, 'OWNER');
    const joined = await workspaceWith(user.id, 'VIEWER', 'Joined');

    const { events, stop } = captureAccessChanges();
    try {
      await (await agentFor(user)).delete(`${API}/me`).expect(204);
    } finally {
      stop();
    }
    expect(await prisma.client.workspaceMember.count({ where: { userId: user.id } })).toBe(0);
    expect(events).toHaveLength(2);
    expect(events).toEqual(
      expect.arrayContaining([
        new WorkspaceAccessChangedEvent({ workspaceId: owned.id, userId: user.id }),
        new WorkspaceAccessChangedEvent({ workspaceId: joined.id, userId: user.id }),
      ]),
    );

    const coAgent = await agentFor(coOwner);
    const members = await coAgent.get(`${API}/workspaces/${owned.id}/members`).expect(200);
    expect((members.body as { userId: string }[]).map((m) => m.userId)).toEqual([coOwner.id]);
    const detail = await coAgent.get(`${API}/workspaces/${owned.id}`).expect(200);
    expect(detail.body.memberCount).toBe(1);
  });

  it("deletes the user's board roles in every workspace", async () => {
    const user = await createUser();
    const ws = await workspaceWith(user.id, 'MEMBER');
    const other = await workspaceWith(user.id, 'ADMIN');
    const colleague = await createUser();
    await addMember(ws.id, colleague.id, 'MEMBER');
    const a = await createBoard({ workspaceId: ws.id });
    const b = await createBoard({ workspaceId: other.id });
    await addBoardMember(a.id, user.id, 'ADMIN');
    await addBoardMember(b.id, user.id, 'VIEWER');
    await addBoardMember(a.id, colleague.id, 'MEMBER');

    await (await agentFor(user)).delete(`${API}/me`).expect(204);

    expect(await prisma.client.boardMember.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.client.boardMember.count({ where: { userId: colleague.id } })).toBe(1);
  });

  it('keeps the memberships when blocked by LAST_OWNER', async () => {
    const user = await createUser();
    await workspaceWith(user.id, 'OWNER');
    await workspaceWith(user.id, 'MEMBER');
    const { events, stop } = captureAccessChanges();
    try {
      expect((await (await agentFor(user)).delete(`${API}/me`)).status).toBe(409);
    } finally {
      stop();
    }
    expect(await prisma.client.workspaceMember.count({ where: { userId: user.id } })).toBe(2);
    expect(events).toEqual([]);
  });
});

describe('WorkspacesService.lockSoleOwnedWorkspaces', () => {
  it('locks the Owner rows of a workspace the user was promoted in while it waited', async () => {
    const user = await createUser();
    const other = await createUser();
    const ws = await workspaceWith(other.id, 'OWNER');
    await addMember(ws.id, user.id, 'MEMBER');
    const service = app.get(WorkspacesService);

    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let result!: Promise<{ id: string; name: string }[]>;
    let locker: Promise<unknown> = Promise.resolve();
    try {
      await prisma.client.$transaction(
        async (tx) => {
          // A promotion that commits while lockSoleOwnedWorkspaces waits for the user's row.
          await tx.workspaceMember.update({
            where: { workspaceId_userId: { workspaceId: ws.id, userId: user.id } },
            data: { role: 'OWNER' },
          });
          result = new Promise((resolve, reject) => {
            locker = prisma.client
              .$transaction(
                async (tx2) => {
                  resolve(await service.lockSoleOwnedWorkspaces(tx2, user.id));
                  await released;
                },
                { timeout: 15_000 },
              )
              .catch(reject);
          });
          await waitForLockWaiter();
        },
        { timeout: 15_000 },
      );
      // Now an Owner, but the other Owner covers the workspace...
      expect(await result).toEqual([]);
      // ...and their row stays locked until the caller commits, so they cannot leave meanwhile.
      await expect(
        prisma.client.$queryRaw`
          SELECT 1 FROM "WorkspaceMember"
          WHERE "workspaceId" = ${ws.id}::uuid AND "userId" = ${other.id}::uuid
          FOR UPDATE NOWAIT`,
      ).rejects.toThrow(/lock/);
    } finally {
      release();
      await locker;
    }
  });
});

describe('GET /workspaces/:wid/members', () => {
  it('lists the members sorted by name to any member, Viewers included', async () => {
    const viewer = await createUser({ name: 'Zed Viewer' });
    const owner = await createUser({ name: 'Ann Owner', avatarUrl: 'https://example.com/a.png' });
    const ws = await workspaceWith(viewer.id, 'VIEWER');
    const ownerRow = await addMember(ws.id, owner.id, 'OWNER');
    await workspaceWith((await createUser()).id, 'OWNER'); // other workspaces are not listed

    const res = await (await agentFor(viewer)).get(`${API}/workspaces/${ws.id}/members`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        userId: owner.id,
        name: 'Ann Owner',
        email: owner.email,
        avatarUrl: 'https://example.com/a.png',
        role: 'OWNER',
        joinedAt: ownerRow.joinedAt.toISOString(),
      },
      expect.objectContaining({ userId: viewer.id, role: 'VIEWER', avatarUrl: null }),
    ]);
  });

  it('is 404 for a non-member', async () => {
    const ws = await workspaceWith((await createUser()).id, 'OWNER');
    const agent = await agentFor(await createUser());
    expect((await agent.get(`${API}/workspaces/${ws.id}/members`)).status).toBe(404);
  });
});

/** A workspace with an `actor` of role `actorRole` and a `target` of role `targetRole`. */
async function membersSetup(actorRole: WorkspaceRole, targetRole: WorkspaceRole) {
  const actor = await createUser();
  const target = await createUser();
  const ws = await workspaceWith(actor.id, actorRole, 'Acme');
  await addMember(ws.id, target.id, targetRole);
  return { actor, target, ws, agent: await agentFor(actor) };
}

const roleOf = async (workspaceId: string, userId: string) =>
  (
    await prisma.client.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
    })
  )?.role ?? null;

const activeOwners = (workspaceId: string) =>
  prisma.client.workspaceMember.count({
    where: { workspaceId, role: 'OWNER', user: { deletedAt: null } },
  });

describe('PATCH /workspaces/:wid/members/:uid', () => {
  it('lets an Admin change a Member to Viewer and emits an access change', async () => {
    const { target, ws, agent } = await membersSetup('ADMIN', 'MEMBER');
    const { events, stop } = captureAccessChanges();
    let res: request.Response;
    try {
      res = await agent
        .patch(`${API}/workspaces/${ws.id}/members/${target.id}`)
        .send({ role: 'VIEWER' });
    } finally {
      stop();
    }
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      userId: target.id,
      name: target.name,
      email: target.email,
      avatarUrl: null,
      role: 'VIEWER',
      joinedAt: expect.any(String) as unknown,
    });
    expect(await roleOf(ws.id, target.id)).toBe('VIEWER');
    expect(events).toEqual([
      new WorkspaceAccessChangedEvent({ workspaceId: ws.id, userId: target.id }),
    ]);
  });

  it('lets an Admin promote a Member to Admin', async () => {
    const { target, ws, agent } = await membersSetup('ADMIN', 'MEMBER');
    await agent
      .patch(`${API}/workspaces/${ws.id}/members/${target.id}`)
      .send({ role: 'ADMIN' })
      .expect(200);
    expect(await roleOf(ws.id, target.id)).toBe('ADMIN');
  });

  it('forbids an Admin to change an Owner or to promote anyone to Owner (403)', async () => {
    const { actor, target, ws, agent } = await membersSetup('ADMIN', 'OWNER');
    const member = await createUser();
    await addMember(ws.id, member.id, 'MEMBER');
    const { events, stop } = captureAccessChanges();
    try {
      for (const [uid, role] of [
        [target.id, 'ADMIN'],
        [member.id, 'OWNER'],
        [actor.id, 'OWNER'],
      ] as const) {
        const res = await agent.patch(`${API}/workspaces/${ws.id}/members/${uid}`).send({ role });
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe(ErrorCode.FORBIDDEN);
      }
    } finally {
      stop();
    }
    expect(await roleOf(ws.id, target.id)).toBe('OWNER');
    expect(await roleOf(ws.id, member.id)).toBe('MEMBER');
    expect(await roleOf(ws.id, actor.id)).toBe('ADMIN');
    expect(events).toEqual([]);
  });

  it('lets an Owner promote a Member to Owner and demote another Owner', async () => {
    const { target, ws, agent } = await membersSetup('OWNER', 'MEMBER');
    const path = `${API}/workspaces/${ws.id}/members/${target.id}`;
    await agent.patch(path).send({ role: 'OWNER' }).expect(200);
    expect(await roleOf(ws.id, target.id)).toBe('OWNER');
    await agent.patch(path).send({ role: 'MEMBER' }).expect(200);
    expect(await roleOf(ws.id, target.id)).toBe('MEMBER');
  });

  it('forbids Members and Viewers (403)', async () => {
    for (const role of ['MEMBER', 'VIEWER'] as const) {
      const { target, ws, agent } = await membersSetup(role, 'VIEWER');
      const res = await agent
        .patch(`${API}/workspaces/${ws.id}/members/${target.id}`)
        .send({ role: 'MEMBER' });
      expect(res.status).toBe(403);
      expect(await roleOf(ws.id, target.id)).toBe('VIEWER');
    }
  });

  it('is 404 when the target is not a member, 422 for an invalid role', async () => {
    const { target, ws, agent } = await membersSetup('OWNER', 'MEMBER');
    for (const uid of [(await createUser()).id, randomUUID(), 'not-a-uuid']) {
      const res = await agent
        .patch(`${API}/workspaces/${ws.id}/members/${uid}`)
        .send({ role: 'VIEWER' });
      expect(res.status).toBe(404);
    }
    const res = await agent
      .patch(`${API}/workspaces/${ws.id}/members/${target.id}`)
      .send({ role: 'GOD' });
    expect(res.status).toBe(422);
    expect(await roleOf(ws.id, target.id)).toBe('MEMBER');
  });

  it('does not let the last Owner downgrade themselves (409 LAST_OWNER)', async () => {
    const { actor, ws, agent } = await membersSetup('OWNER', 'ADMIN');
    const { events, stop } = captureAccessChanges();
    let res: request.Response;
    try {
      res = await agent
        .patch(`${API}/workspaces/${ws.id}/members/${actor.id}`)
        .send({ role: 'ADMIN' });
    } finally {
      stop();
    }
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe(ErrorCode.LAST_OWNER);
    expect(await roleOf(ws.id, actor.id)).toBe('OWNER');
    expect(events).toEqual([]);
  });

  it('does not count a deleted Owner as the other Owner', async () => {
    const { actor, ws, agent } = await membersSetup('OWNER', 'ADMIN');
    await addMember(ws.id, (await createUser({ deletedAt: new Date() })).id, 'OWNER');
    const res = await agent
      .patch(`${API}/workspaces/${ws.id}/members/${actor.id}`)
      .send({ role: 'MEMBER' });
    expect(res.status).toBe(409);
    expect(await roleOf(ws.id, actor.id)).toBe('OWNER');
  });

  it('lets only one of two Owners demoting each other at once succeed', async () => {
    for (let round = 0; round < 3; round++) {
      const { actor: a, target: b, ws, agent: agentA } = await membersSetup('OWNER', 'OWNER');
      const agentB = await agentFor(b);
      const statuses = (
        await Promise.all([
          agentA.patch(`${API}/workspaces/${ws.id}/members/${b.id}`).send({ role: 'ADMIN' }),
          agentB.patch(`${API}/workspaces/${ws.id}/members/${a.id}`).send({ role: 'ADMIN' }),
        ])
      ).map((r) => r.status);
      // The loser was demoted first: 403 (no longer an Owner), or 409 if it is checked as last Owner.
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect(statuses.filter((s) => s === 403 || s === 409)).toHaveLength(1);
      expect(await activeOwners(ws.id)).toBe(1);
    }
  });

  it('waits for locked Owner rows and re-checks after a concurrent change', async () => {
    const { actor, target, ws, agent } = await membersSetup('OWNER', 'OWNER');
    let pending: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // A concurrent operation holds the Owner rows while it demotes the other Owner.
        await tx.$queryRaw`SELECT 1 FROM "WorkspaceMember" WHERE "workspaceId" = ${ws.id}::uuid ORDER BY "userId" FOR UPDATE`;
        await tx.workspaceMember.update({
          where: { workspaceId_userId: { workspaceId: ws.id, userId: target.id } },
          data: { role: 'ADMIN' },
        });
        pending = agent
          .patch(`${API}/workspaces/${ws.id}/members/${actor.id}`)
          .send({ role: 'ADMIN' })
          .then((r) => r);
        await waitForLockWaiter();
      },
      { timeout: 15_000 },
    );
    const res = await pending!;
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe(ErrorCode.LAST_OWNER);
    expect(await roleOf(ws.id, actor.id)).toBe('OWNER');
  });
});

describe('DELETE /workspaces/:wid/members/:uid', () => {
  it('lets an Admin remove a Member and emits an access change', async () => {
    const { target, ws, agent } = await membersSetup('ADMIN', 'MEMBER');
    const { events, stop } = captureAccessChanges();
    try {
      await agent.delete(`${API}/workspaces/${ws.id}/members/${target.id}`).expect(204);
    } finally {
      stop();
    }
    expect(await roleOf(ws.id, target.id)).toBeNull();
    expect(events).toEqual([
      new WorkspaceAccessChangedEvent({ workspaceId: ws.id, userId: target.id }),
    ]);
    expect((await (await agentFor(target)).get(`${API}/workspaces/${ws.id}`)).status).toBe(404);
  });

  it("deletes the removed member's board roles in this workspace only", async () => {
    const { target, ws, agent } = await membersSetup('ADMIN', 'MEMBER');
    const board = await createBoard({ workspaceId: ws.id });
    const otherBoard = await createBoard({ workspaceId: ws.id });
    const elsewhere = await createBoard();
    await addMember(elsewhere.workspaceId, target.id, 'MEMBER');
    for (const id of [board.id, otherBoard.id, elsewhere.id]) {
      await addBoardMember(id, target.id, 'ADMIN');
    }
    const stays = await createUser();
    await addMember(ws.id, stays.id, 'MEMBER');
    await addBoardMember(board.id, stays.id, 'MEMBER');

    await agent.delete(`${API}/workspaces/${ws.id}/members/${target.id}`).expect(204);

    expect(
      (await prisma.client.boardMember.findMany({ where: { userId: target.id } })).map(
        (m) => m.boardId,
      ),
    ).toEqual([elsewhere.id]);
    expect(await prisma.client.boardMember.count({ where: { userId: stays.id } })).toBe(1);
  });

  it('keeps the board roles when the removal is refused', async () => {
    const { target, ws, agent } = await membersSetup('ADMIN', 'OWNER');
    const board = await createBoard({ workspaceId: ws.id });
    await addBoardMember(board.id, target.id, 'ADMIN');
    expect((await agent.delete(`${API}/workspaces/${ws.id}/members/${target.id}`)).status).toBe(
      403,
    );
    expect(await prisma.client.boardMember.count({ where: { userId: target.id } })).toBe(1);
  });

  it('forbids an Admin to remove an Owner (403)', async () => {
    const { target, ws, agent } = await membersSetup('ADMIN', 'OWNER');
    const res = await agent.delete(`${API}/workspaces/${ws.id}/members/${target.id}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe(ErrorCode.FORBIDDEN);
    expect(await roleOf(ws.id, target.id)).toBe('OWNER');
  });

  it('lets an Owner remove another Owner', async () => {
    const { target, ws, agent } = await membersSetup('OWNER', 'OWNER');
    await agent.delete(`${API}/workspaces/${ws.id}/members/${target.id}`).expect(204);
    expect(await roleOf(ws.id, target.id)).toBeNull();
  });

  it('forbids Members and Viewers to remove someone else (403)', async () => {
    for (const role of ['MEMBER', 'VIEWER'] as const) {
      const { target, ws, agent } = await membersSetup(role, 'VIEWER');
      const res = await agent.delete(`${API}/workspaces/${ws.id}/members/${target.id}`);
      expect(res.status).toBe(403);
      expect(await roleOf(ws.id, target.id)).toBe('VIEWER');
    }
  });

  it('lets any member leave, an Owner too while another Owner remains', async () => {
    for (const role of ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'] as const) {
      const { actor, ws, agent } = await membersSetup(role, 'OWNER');
      const { events, stop } = captureAccessChanges();
      try {
        await agent.delete(`${API}/workspaces/${ws.id}/members/${actor.id}`).expect(204);
      } finally {
        stop();
      }
      expect(await roleOf(ws.id, actor.id)).toBeNull();
      expect(events).toEqual([
        new WorkspaceAccessChangedEvent({ workspaceId: ws.id, userId: actor.id }),
      ]);
    }
  });

  it('does not let the last Owner leave (409 LAST_OWNER)', async () => {
    const { actor, ws, agent } = await membersSetup('OWNER', 'ADMIN');
    const { events, stop } = captureAccessChanges();
    let res: request.Response;
    try {
      res = await agent.delete(`${API}/workspaces/${ws.id}/members/${actor.id}`);
    } finally {
      stop();
    }
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe(ErrorCode.LAST_OWNER);
    expect(await roleOf(ws.id, actor.id)).toBe('OWNER');
    expect(events).toEqual([]);
  });

  it('is 404 when the target is not a member', async () => {
    const { ws, agent } = await membersSetup('OWNER', 'MEMBER');
    for (const uid of [(await createUser()).id, 'not-a-uuid']) {
      expect((await agent.delete(`${API}/workspaces/${ws.id}/members/${uid}`)).status).toBe(404);
    }
  });

  it('waits for locked Owner rows and re-checks after a concurrent change', async () => {
    const { actor, target, ws, agent } = await membersSetup('OWNER', 'OWNER');
    let pending: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // A concurrent operation holds the Owner rows while it removes the other Owner.
        await tx.$queryRaw`SELECT 1 FROM "WorkspaceMember" WHERE "workspaceId" = ${ws.id}::uuid ORDER BY "userId" FOR UPDATE`;
        await tx.workspaceMember.delete({
          where: { workspaceId_userId: { workspaceId: ws.id, userId: target.id } },
        });
        pending = agent.delete(`${API}/workspaces/${ws.id}/members/${actor.id}`).then((r) => r);
        await waitForLockWaiter();
      },
      { timeout: 15_000 },
    );
    const res = await pending!;
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe(ErrorCode.LAST_OWNER);
    expect(await roleOf(ws.id, actor.id)).toBe('OWNER');
  });

  it('lets only one of two Owners leaving at once succeed', async () => {
    for (let round = 0; round < 3; round++) {
      const { actor: a, target: b, ws, agent: agentA } = await membersSetup('OWNER', 'OWNER');
      const agentB = await agentFor(b);
      const statuses = (
        await Promise.all([
          agentA.delete(`${API}/workspaces/${ws.id}/members/${a.id}`),
          agentB.delete(`${API}/workspaces/${ws.id}/members/${b.id}`),
        ])
      ).map((r) => r.status);
      expect(statuses.sort()).toEqual([204, 409]);
      expect(await activeOwners(ws.id)).toBe(1);
    }
  });
});

describe('Owner changes racing DELETE /me', () => {
  it('never leaves 0 Owners when one Owner deletes their account while the other is demoted', async () => {
    for (let round = 0; round < 3; round++) {
      const { target: b, ws, agent: agentA } = await membersSetup('OWNER', 'OWNER');
      const agentB = await agentFor(b);
      const [deleted, demoted] = await Promise.all([
        agentA.delete(`${API}/me`),
        agentB.patch(`${API}/workspaces/${ws.id}/members/${b.id}`).send({ role: 'ADMIN' }),
      ]);
      expect([deleted.status, demoted.status].filter((s) => s === 409)).toHaveLength(1);
      expect(await activeOwners(ws.id)).toBe(1);
    }
  });

  it('makes DELETE /me wait for a demotion holding the Owner rows, then refuse', async () => {
    const { actor: a, target: b, ws, agent: agentA } = await membersSetup('OWNER', 'OWNER');
    let pending: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "WorkspaceMember" WHERE "workspaceId" = ${ws.id}::uuid ORDER BY "userId" FOR UPDATE`;
        await tx.workspaceMember.update({
          where: { workspaceId_userId: { workspaceId: ws.id, userId: b.id } },
          data: { role: 'ADMIN' },
        });
        pending = agentA.delete(`${API}/me`).then((r) => r);
        await waitForLockWaiter();
      },
      { timeout: 15_000 },
    );
    expect((await pending!).status).toBe(409);
    expect(await roleOf(ws.id, a.id)).toBe('OWNER');
  });

  it('does not deadlock DELETE /workspaces with a co-Owner deleting their account', async () => {
    const a = await createUser();
    const b = await createUser(); // uuid v7: b.id sorts after a.id
    const ws = await createWorkspace({ name: 'Acme' });
    // b's row first in the heap, so a cascade delete would reach it before a's row.
    await addMember(ws.id, b.id, 'OWNER');
    await addMember(ws.id, a.id, 'OWNER');
    const [agentA, agentB] = await Promise.all([agentFor(a), agentFor(b)]);

    let deleteMe: Promise<request.Response> | undefined;
    let deleteWs: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "WorkspaceMember" WHERE "workspaceId" = ${ws.id}::uuid AND "userId" = ${a.id}::uuid FOR UPDATE`;
        // DELETE /me queues first for a's row; the workspace delete then queues behind it.
        deleteMe = agentB.delete(`${API}/me`).then((r) => r);
        await waitForLockWaiter(1);
        deleteWs = agentA
          .delete(`${API}/workspaces/${ws.id}`)
          .send({ confirm: 'Acme' })
          .then((r) => r);
        await waitForLockWaiter(2, '%Workspace%');
      },
      { timeout: 15_000 },
    );
    expect((await deleteMe!).status).toBe(204);
    expect((await deleteWs!).status).toBe(204);
    expect(await prisma.client.workspace.count({ where: { id: ws.id } })).toBe(0);
  });
});

describe('DELETE /me (events)', () => {
  it('emits the access changes even when signing out every session fails', async () => {
    const user = await createUser();
    const ws = await workspaceWith(user.id, 'MEMBER');
    vi.spyOn(app.get(AuthService), 'logoutAll').mockRejectedValueOnce(new Error('redis down'));
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { events, stop } = captureAccessChanges();
    try {
      expect((await (await agentFor(user)).delete(`${API}/me`)).status).toBe(500);
    } finally {
      stop();
    }
    expect(events).toEqual([
      new WorkspaceAccessChangedEvent({ workspaceId: ws.id, userId: user.id }),
    ]);
    expect(logged).toHaveBeenCalled();
  });
});

describe('GET /workspaces/:wid/members (deleted accounts)', () => {
  it('does not list a member whose account is deleted', async () => {
    const owner = await createUser();
    const ws = await workspaceWith(owner.id, 'OWNER');
    const gone = await createUser({ deletedAt: new Date() });
    await addMember(ws.id, gone.id, 'MEMBER');

    const res = await (await agentFor(owner)).get(`${API}/workspaces/${ws.id}/members`).expect(200);
    expect((res.body as { userId: string }[]).map((m) => m.userId)).toEqual([owner.id]);
  });
});

describe('Membership inserts racing DELETE /me', () => {
  it('makes DELETE /me lock the user row first, so a membership committed meanwhile is seen', async () => {
    const user = await createUser();
    const agent = await agentFor(user);
    const ws = await createWorkspace();
    let pending: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // A membership insert in flight: it holds the user row FOR SHARE (as POST /workspaces and
        // invitation accept do) and makes the user the sole Owner of a workspace.
        await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${user.id}::uuid FOR SHARE`;
        await tx.workspaceMember.create({
          data: { workspaceId: ws.id, userId: user.id, role: 'OWNER' },
        });
        pending = agent.delete(`${API}/me`).then((r) => r);
        await waitForLockWaiter(1, '%"User"%');
      },
      { timeout: 15_000 },
    );
    const res = await pending!;
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe(ErrorCode.LAST_OWNER);
    expect(await roleOf(ws.id, user.id)).toBe('OWNER');
  });

  it('refuses POST /workspaces (401) for an account deleted while it waited', async () => {
    const user = await createUser();
    const agent = await agentFor(user);
    let pending: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // DELETE /me in flight: it holds the user row FOR UPDATE and marks the account deleted.
        await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${user.id}::uuid FOR UPDATE`;
        await tx.user.update({ where: { id: user.id }, data: { deletedAt: new Date() } });
        pending = agent
          .post(`${API}/workspaces`)
          .send({ name: 'Late' })
          .then((r) => r);
        await waitForLockWaiter(1, '%"User"%');
      },
      { timeout: 15_000 },
    );
    const res = await pending!;
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe(ErrorCode.UNAUTHENTICATED);
    expect(await prisma.client.workspace.count()).toBe(0);
    expect(await prisma.client.workspaceMember.count({ where: { userId: user.id } })).toBe(0);
  });
});
