import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ErrorCode, type WorkspaceRole } from '@kora/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import {
  WORKSPACE_ACCESS_CHANGED_EVENT,
  WorkspaceAccessChangedEvent,
} from '../../src/modules/workspaces/workspace-access-changed.event';
import { addMember, createUser, createWorkspace } from '../setup/factories';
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

/** Resolves once another backend of this database is blocked waiting for a row lock. */
async function waitForLockWaiter(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const [row] = await prisma.client.$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (row && row.waiting > 0n) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('DELETE /me never waited for the Owner row locks');
}
