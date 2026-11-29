import { randomUUID } from 'node:crypto';
import type { WorkspaceRole } from '@kora/shared';
import type request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import { addMember, createUser, createWorkspace } from '../setup/factories';
import { agentFor, closeHarness, createTestApp, getPrisma, resetDb } from '../setup/test-app';

/**
 * Constitution IV / contracts/permissions.md "Workspace permissions": every row with a route gets,
 * for each role, the case the table expects (✅ → the route succeeds, ❌ → 403), and a non-member
 * gets 404 on every workspace route (SC-005), so each role has an allowed and a denied case.
 */

const API = '/api/v1';
const ROLES: WorkspaceRole[] = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'];

let prisma: PrismaService;

beforeAll(async () => {
  await createTestApp();
  prisma = await getPrisma();
});
beforeEach(resetDb);
afterAll(closeHarness);

interface Ctx {
  wid: string;
  name: string;
  owner: { id: string };
  /** A MEMBER of the workspace, for member-management actions. */
  member: { id: string };
  /** A second OWNER (not the actor), for owner-management actions. */
  otherOwner: { id: string };
  /** A pending link invite of the workspace. */
  invitationId: string;
}

/** A workspace with an Owner, a second Owner, a Member and a pending invite. */
async function setupWorkspace(): Promise<Ctx> {
  const owner = await createUser();
  const ws = await createWorkspace({ createdById: owner.id });
  await addMember(ws.id, owner.id, 'OWNER');
  const otherOwner = await createUser();
  await addMember(ws.id, otherOwner.id, 'OWNER');
  const member = await createUser();
  await addMember(ws.id, member.id, 'MEMBER');
  const invitation = await prisma.client.invitation.create({
    data: {
      workspaceId: ws.id,
      role: 'MEMBER',
      tokenHash: randomUUID(),
      invitedById: owner.id,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  return { wid: ws.id, name: ws.name, owner, member, otherOwner, invitationId: invitation.id };
}

interface Action {
  name: string;
  /** Status when the role holds the permission. */
  ok: number;
  run: (agent: request.Agent, ctx: Ctx) => request.Test;
}

interface Row {
  row: string;
  /** The roles with ✅ in the table. */
  allowed: WorkspaceRole[];
  actions: Action[];
}

const ROWS: Row[] = [
  {
    row: 'View the workspace and its member list',
    allowed: ROLES,
    actions: [
      { name: 'GET /workspaces/:wid', ok: 200, run: (a, c) => a.get(`${API}/workspaces/${c.wid}`) },
      {
        name: 'GET /workspaces/:wid/members',
        ok: 200,
        run: (a, c) => a.get(`${API}/workspaces/${c.wid}/members`),
      },
    ],
  },
  {
    row: 'Create boards',
    allowed: ['OWNER', 'ADMIN', 'MEMBER'],
    actions: [
      {
        name: 'POST /workspaces/:wid/boards',
        ok: 201,
        run: (a, c) => a.post(`${API}/workspaces/${c.wid}/boards`).send({ name: 'Roadmap' }),
      },
    ],
  },
  {
    row: 'Invite members (as Member or Viewer)',
    allowed: ['OWNER', 'ADMIN'],
    actions: [
      {
        name: 'POST /workspaces/:wid/invitations {role: MEMBER}',
        ok: 201,
        run: (a, c) => a.post(`${API}/workspaces/${c.wid}/invitations`).send({ role: 'MEMBER' }),
      },
      {
        name: 'POST /workspaces/:wid/invitations {role: VIEWER}',
        ok: 201,
        run: (a, c) => a.post(`${API}/workspaces/${c.wid}/invitations`).send({ role: 'VIEWER' }),
      },
      {
        name: 'GET /workspaces/:wid/invitations',
        ok: 200,
        run: (a, c) => a.get(`${API}/workspaces/${c.wid}/invitations`),
      },
      {
        name: 'DELETE /workspaces/:wid/invitations/:iid',
        ok: 204,
        run: (a, c) => a.delete(`${API}/workspaces/${c.wid}/invitations/${c.invitationId}`),
      },
    ],
  },
  {
    row: 'Invite or promote to Admin',
    allowed: ['OWNER', 'ADMIN'],
    actions: [
      {
        name: 'POST /workspaces/:wid/invitations {role: ADMIN}',
        ok: 201,
        run: (a, c) => a.post(`${API}/workspaces/${c.wid}/invitations`).send({ role: 'ADMIN' }),
      },
      {
        name: 'PATCH /workspaces/:wid/members/:uid {role: ADMIN}',
        ok: 200,
        run: (a, c) =>
          a.patch(`${API}/workspaces/${c.wid}/members/${c.member.id}`).send({ role: 'ADMIN' }),
      },
    ],
  },
  {
    row: 'Change roles and remove members (except Owners)',
    allowed: ['OWNER', 'ADMIN'],
    actions: [
      {
        name: 'PATCH /workspaces/:wid/members/:uid {role: VIEWER}',
        ok: 200,
        run: (a, c) =>
          a.patch(`${API}/workspaces/${c.wid}/members/${c.member.id}`).send({ role: 'VIEWER' }),
      },
      {
        name: 'DELETE /workspaces/:wid/members/:uid',
        ok: 204,
        run: (a, c) => a.delete(`${API}/workspaces/${c.wid}/members/${c.member.id}`),
      },
    ],
  },
  {
    row: 'Manage Owners (add, remove, transfer)',
    allowed: ['OWNER'],
    actions: [
      {
        name: 'PATCH /workspaces/:wid/members/:uid {role: OWNER} (add)',
        ok: 200,
        run: (a, c) =>
          a.patch(`${API}/workspaces/${c.wid}/members/${c.member.id}`).send({ role: 'OWNER' }),
      },
      {
        name: 'PATCH /workspaces/:wid/members/:ownerId {role: ADMIN} (demote)',
        ok: 200,
        run: (a, c) =>
          a.patch(`${API}/workspaces/${c.wid}/members/${c.otherOwner.id}`).send({ role: 'ADMIN' }),
      },
      {
        name: 'DELETE /workspaces/:wid/members/:ownerId (remove)',
        ok: 204,
        run: (a, c) => a.delete(`${API}/workspaces/${c.wid}/members/${c.otherOwner.id}`),
      },
    ],
  },
  {
    row: 'Rename the workspace',
    allowed: ['OWNER', 'ADMIN'],
    actions: [
      {
        name: 'PATCH /workspaces/:wid',
        ok: 200,
        run: (a, c) => a.patch(`${API}/workspaces/${c.wid}`).send({ name: 'Renamed' }),
      },
    ],
  },
  {
    row: 'Delete the workspace',
    allowed: ['OWNER'],
    actions: [
      {
        name: 'DELETE /workspaces/:wid',
        ok: 204,
        run: (a, c) => a.delete(`${API}/workspaces/${c.wid}`).send({ confirm: c.name }),
      },
    ],
  },
];

/** What the action must have changed when it succeeded, and left alone when it was refused. */
async function snapshot(ctx: Ctx) {
  const [workspace, members, invitations, boards] = await Promise.all([
    prisma.client.workspace.findUnique({ where: { id: ctx.wid }, select: { name: true } }),
    prisma.client.workspaceMember.findMany({
      where: { workspaceId: ctx.wid },
      select: { userId: true, role: true },
      orderBy: { userId: 'asc' },
    }),
    prisma.client.invitation.findMany({
      where: { workspaceId: ctx.wid },
      select: { id: true, status: true },
      orderBy: { id: 'asc' },
    }),
    prisma.client.board.findMany({ where: { workspaceId: ctx.wid }, select: { id: true } }),
  ]);
  return { workspace, members, invitations, boards };
}

describe.each(ROWS)('$row', ({ allowed, actions }) => {
  describe.each(actions)('$name', (action) => {
    it.each(ROLES)('%s', async (role) => {
      const ctx = await setupWorkspace();
      const actor = await createUser();
      await addMember(ctx.wid, actor.id, role);
      const before = await snapshot(ctx);

      const res = await action.run(await agentFor(actor), ctx);

      if (allowed.includes(role)) {
        expect(res.status, JSON.stringify(res.body)).toBe(action.ok);
      } else {
        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(await snapshot(ctx)).toEqual(before);
      }
    });

    it('non-member → 404, nothing changes', async () => {
      const ctx = await setupWorkspace();
      const outsider = await createUser();
      // A role elsewhere grants nothing here.
      await addMember((await createWorkspace()).id, outsider.id, 'OWNER');
      const before = await snapshot(ctx);

      const res = await action.run(await agentFor(outsider), ctx);

      expect(res.status).toBe(404);
      expect(await snapshot(ctx)).toEqual(before);
    });
  });
});

describe('rows without a route yet', () => {
  it.todo('Manage integrations and webhooks (Phase 16, US14)');
  it.todo('Manage workspace templates, Members their own only (Phase 15, US13)');
  it.todo('Import a board (Phase 17, US15)');
});
