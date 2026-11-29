import { createHash, randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  ErrorCode,
  hasWorkspacePermission,
  workspacePermissions,
  type WorkspaceRole,
} from '@kora/shared';
import type { Job, Queue } from 'bullmq';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { APP_CONFIG } from '../../src/infra/config/config.module';
import type { Env } from '../../src/infra/config/env';
import type { EmailJob } from '../../src/infra/mail/mail.types';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import { CLOCK, type Clock } from '../../src/modules/auth/session.service';
import { invitationScanOrder, rewriteInvitation, waitForLockWaiter } from '../setup/db-locks';
import { expireInvitations } from '../../src/modules/workspaces/invitations/expire-invitations';
import { addMember, createUser, createWorkspace } from '../setup/factories';
import { agentFor, closeHarness, createTestApp, getPrisma, resetDb } from '../setup/test-app';

const API = '/api/v1';
const DAY_MS = 24 * 60 * 60 * 1000;

let clockOffset = 0;
const clock: Clock = { now: () => new Date(Date.now() + clockOffset) };

let app: NestExpressApplication;
let prisma: PrismaService;
let appUrl: string;

beforeAll(async () => {
  app = await createTestApp({ overrides: [{ provide: CLOCK, useValue: clock }] });
  prisma = await getPrisma();
  appUrl = app.get<Env>(APP_CONFIG).APP_URL;
});
beforeEach(async () => {
  clockOffset = 0;
  await resetDb();
});
afterAll(closeHarness);

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const notFoundBody = {
  error: { code: ErrorCode.NOT_FOUND, message: expect.any(String) as unknown },
};

async function emailJobs(): Promise<EmailJob[]> {
  const queue = app.get<Queue<EmailJob>>(getQueueToken('email'));
  return (await queue.getJobs(['waiting'])).map((job: Job<EmailJob>) => job.data);
}

/** A workspace (named 'Acme') with an inviter of the given role. */
async function inviterSetup(role: WorkspaceRole = 'ADMIN') {
  const inviter = await createUser({ name: 'Ada Admin' });
  const ws = await createWorkspace({ name: 'Acme' });
  await addMember(ws.id, inviter.id, role);
  return { inviter, ws, agent: await agentFor(inviter) };
}

/** Creates an invitation through the API and returns its id and raw token. */
async function invite(
  agent: request.Agent,
  workspaceId: string,
  body: { email?: string; role: string },
): Promise<{ id: string; token: string }> {
  const res = await agent.post(`${API}/workspaces/${workspaceId}/invitations`).send(body);
  expect(res.status).toBe(201);
  const url = (res.body as { url: string }).url;
  return {
    id: (res.body as { invitation: { id: string } }).invitation.id,
    token: url.slice(`${appUrl}/invite/`.length),
  };
}

const accept = async (user: { id: string }, token: string) =>
  (await agentFor(user)).post(`${API}/invitations/${token}/accept`);

const preview = (token: string) => request(app.getHttpServer()).get(`${API}/invitations/${token}`);

const statusOf = async (id: string) =>
  (await prisma.client.invitation.findUniqueOrThrow({ where: { id } })).status;

const roleOf = async (workspaceId: string, userId: string) =>
  (
    await prisma.client.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
    })
  )?.role;

describe('POST /workspaces/:wid/invitations', () => {
  it('creates an email invite valid for 7 days, stores only the token hash and emails the link', async () => {
    const { inviter, ws, agent } = await inviterSetup('ADMIN');
    const before = Date.now();
    const res = await agent
      .post(`${API}/workspaces/${ws.id}/invitations`)
      .send({ email: 'Bob@Example.com', role: 'MEMBER' });

    expect(res.status).toBe(201);
    const { invitation, url } = res.body as {
      invitation: { id: string; expiresAt: string };
      url: string;
    };
    expect(invitation).toEqual({
      id: expect.any(String) as unknown,
      email: 'bob@example.com', // normalized by the shared email schema
      role: 'MEMBER',
      status: 'PENDING',
      expiresAt: expect.any(String) as unknown,
      invitedBy: { id: inviter.id, name: 'Ada Admin' },
    });
    const expiresAt = Date.parse(invitation.expiresAt);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 7 * DAY_MS);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 7 * DAY_MS);

    expect(url).toMatch(new RegExp(`^${appUrl}/invite/[A-Za-z0-9_-]{43}$`));
    const token = url.slice(`${appUrl}/invite/`.length);
    const row = await prisma.client.invitation.findUniqueOrThrow({ where: { id: invitation.id } });
    expect(row).toMatchObject({ workspaceId: ws.id, invitedById: inviter.id, acceptedById: null });
    expect(row.tokenHash).toBe(sha256(token));

    expect(await emailJobs()).toEqual([
      {
        to: 'bob@example.com',
        template: 'invitation',
        props: { workspaceName: 'Acme', inviterName: 'Ada Admin', role: 'MEMBER', url },
        locale: 'en',
      },
    ]);
  });

  it('emails in the locale of an existing account with that address', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    await createUser({ email: 'vi@example.com', locale: 'vi' });
    await invite(agent, ws.id, { email: 'vi@example.com', role: 'VIEWER' });
    expect((await emailJobs()).map((j) => j.locale)).toEqual(['vi']);
  });

  it('creates a link invite (no email) and sends nothing', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    const res = await agent
      .post(`${API}/workspaces/${ws.id}/invitations`)
      .send({ role: 'VIEWER' })
      .expect(201);
    expect(res.body.invitation).toMatchObject({ email: null, role: 'VIEWER', status: 'PENDING' });
    expect(res.body.url).toMatch(new RegExp(`^${appUrl}/invite/`));
    expect(await emailJobs()).toEqual([]);
  });

  it('lets Owners and Admins invite Admins', async () => {
    for (const role of ['OWNER', 'ADMIN'] as const) {
      const { ws, agent } = await inviterSetup(role);
      await invite(agent, ws.id, { role: 'ADMIN' });
    }
  });

  it('forbids Members and Viewers (403) and hides the workspace from non-members (404)', async () => {
    for (const role of ['MEMBER', 'VIEWER'] as const) {
      const { ws, agent } = await inviterSetup(role);
      expect(
        (await agent.post(`${API}/workspaces/${ws.id}/invitations`).send({ role: 'VIEWER' }))
          .status,
      ).toBe(403);
    }
    const ws = await createWorkspace();
    const stranger = await agentFor(await createUser());
    expect(
      (await stranger.post(`${API}/workspaces/${ws.id}/invitations`).send({ role: 'VIEWER' }))
        .status,
    ).toBe(404);
    expect(await prisma.client.invitation.count()).toBe(0);
  });

  it('rejects an Owner role, a bad email and a reserved address (422)', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    for (const body of [
      { role: 'OWNER' },
      { email: 'not-an-email', role: 'MEMBER' },
      { email: 'x@deleted.invalid', role: 'MEMBER' },
    ]) {
      const res = await agent.post(`${API}/workspaces/${ws.id}/invitations`).send(body);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe(ErrorCode.VALIDATION);
    }
    expect(await prisma.client.invitation.count()).toBe(0);
  });

  it('is 409 CONFLICT for the email of an existing member (any case)', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const member = await createUser({ email: 'Member@Example.com' });
    await addMember(ws.id, member.id, 'VIEWER');
    const res = await agent
      .post(`${API}/workspaces/${ws.id}/invitations`)
      .send({ email: 'MEMBER@example.com', role: 'MEMBER' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe(ErrorCode.CONFLICT);
    expect(await prisma.client.invitation.count()).toBe(0);
    expect(await emailJobs()).toEqual([]);
  });

  it('revokes and replaces a pending invite for the same address', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const first = await invite(agent, ws.id, { email: 'bob@example.com', role: 'VIEWER' });
    const other = await invite(agent, ws.id, { email: 'carol@example.com', role: 'VIEWER' });
    const second = await invite(agent, ws.id, { email: 'BOB@example.com', role: 'MEMBER' });

    expect(await statusOf(first.id)).toBe('REVOKED');
    expect(await statusOf(second.id)).toBe('PENDING');
    expect(await statusOf(other.id)).toBe('PENDING');
    expect((await preview(first.token)).status).toBe(404);
    expect((await preview(second.token)).status).toBe(200);
  });

  it('refuses an email invite from an inviter whose own email is unverified (403 EMAIL_NOT_VERIFIED)', async () => {
    const { inviter, ws, agent } = await inviterSetup('ADMIN');
    await prisma.client.user.update({ where: { id: inviter.id }, data: { emailVerifiedAt: null } });

    const res = await agent
      .post(`${API}/workspaces/${ws.id}/invitations`)
      .send({ email: 'bob@example.com', role: 'MEMBER' });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: ErrorCode.FORBIDDEN,
      details: { reason: 'EMAIL_NOT_VERIFIED' },
    });
    expect(await prisma.client.invitation.count()).toBe(0);
    expect(await emailJobs()).toEqual([]);

    // A link invite sends no email, so it needs no verified address.
    await agent.post(`${API}/workspaces/${ws.id}/invitations`).send({ role: 'MEMBER' }).expect(201);
  });

  it('allows 30 email invites per inviter per hour, then 429 with Retry-After; links are not counted', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    for (let i = 0; i < 30; i++) {
      await invite(agent, ws.id, { email: `guest${i}@example.com`, role: 'VIEWER' });
    }
    const res = await agent
      .post(`${API}/workspaces/${ws.id}/invitations`)
      .send({ email: 'guest30@example.com', role: 'VIEWER' });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe(ErrorCode.RATE_LIMITED);
    const retryAfter = Number(res.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(60);
    expect(retryAfter).toBeLessThanOrEqual(3600);
    expect(await prisma.client.invitation.count({ where: { email: 'guest30@example.com' } })).toBe(
      0,
    );

    // Link invites are not limited, and the cap is per inviter.
    await agent.post(`${API}/workspaces/${ws.id}/invitations`).send({ role: 'VIEWER' }).expect(201);
    const other = await createUser();
    await addMember(ws.id, other.id, 'OWNER');
    await invite(await agentFor(other), ws.id, { email: 'guest30@example.com', role: 'VIEWER' });
  });

  it('requires the CSRF token and a session', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    expect(
      (
        await agent
          .post(`${API}/workspaces/${ws.id}/invitations`)
          .unset('X-CSRF-Token')
          .send({ role: 'VIEWER' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.getHttpServer())
          .post(`${API}/workspaces/${ws.id}/invitations`)
          .send({ role: 'VIEWER' })
      ).status,
    ).toBe(401);
    expect(await prisma.client.invitation.count()).toBe(0);
  });
});

describe('GET /workspaces/:wid/invitations', () => {
  it('lists the pending, unexpired invites of the workspace, newest first', async () => {
    const { inviter, ws, agent } = await inviterSetup('ADMIN');
    const revoked = await invite(agent, ws.id, { email: 'r@example.com', role: 'VIEWER' });
    await agent.delete(`${API}/workspaces/${ws.id}/invitations/${revoked.id}`).expect(204);
    const accepted = await invite(agent, ws.id, { email: 'a@example.com', role: 'VIEWER' });
    await prisma.client.invitation.update({
      where: { id: accepted.id },
      data: { status: 'ACCEPTED' },
    });
    const stale = await invite(agent, ws.id, { role: 'VIEWER' });
    await prisma.client.invitation.update({
      where: { id: stale.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const link = await invite(agent, ws.id, { role: 'MEMBER' });
    const email = await invite(agent, ws.id, { email: 'b@example.com', role: 'ADMIN' });
    const elsewhere = await inviterSetup('OWNER');
    await invite(elsewhere.agent, elsewhere.ws.id, { role: 'VIEWER' });

    const res = await agent.get(`${API}/workspaces/${ws.id}/invitations`).expect(200);
    expect(res.body).toEqual([
      {
        id: email.id,
        email: 'b@example.com',
        role: 'ADMIN',
        status: 'PENDING',
        expiresAt: expect.any(String) as unknown,
        invitedBy: { id: inviter.id, name: 'Ada Admin' },
      },
      expect.objectContaining({ id: link.id, email: null, role: 'MEMBER' }),
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/token/i);
  });

  it('forbids Members (403)', async () => {
    const { ws, agent } = await inviterSetup('MEMBER');
    expect((await agent.get(`${API}/workspaces/${ws.id}/invitations`)).status).toBe(403);
  });
});

describe('DELETE /workspaces/:wid/invitations/:iid', () => {
  it('revokes a pending invite: the link stops working', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const { id, token } = await invite(agent, ws.id, { role: 'MEMBER' });

    await agent.delete(`${API}/workspaces/${ws.id}/invitations/${id}`).expect(204);
    expect(await statusOf(id)).toBe('REVOKED');
    expect((await preview(token)).status).toBe(404);
    expect((await accept(await createUser(), token)).status).toBe(404);
  });

  it('is 404 for an unknown, malformed, already revoked or other workspace invite', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    const elsewhere = await inviterSetup('OWNER');
    const foreign = await invite(elsewhere.agent, elsewhere.ws.id, { role: 'VIEWER' });
    const { id } = await invite(agent, ws.id, { role: 'VIEWER' });
    await agent.delete(`${API}/workspaces/${ws.id}/invitations/${id}`).expect(204);

    for (const iid of [randomUUID(), 'nope', id, foreign.id]) {
      const res = await agent.delete(`${API}/workspaces/${ws.id}/invitations/${iid}`);
      expect(res.status).toBe(404);
    }
    expect(await statusOf(foreign.id)).toBe('PENDING');
  });

  it('forbids Members (403)', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    const { id } = await invite(agent, ws.id, { role: 'VIEWER' });
    const member = await createUser();
    await addMember(ws.id, member.id, 'MEMBER');
    expect(
      (await (await agentFor(member)).delete(`${API}/workspaces/${ws.id}/invitations/${id}`))
        .status,
    ).toBe(403);
    expect(await statusOf(id)).toBe('PENDING');
  });
});

describe('GET /invitations/:token (public preview)', () => {
  it('shows the workspace name, inviter and role without a session', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const email = await invite(agent, ws.id, { email: 'bob@example.com', role: 'MEMBER' });
    const link = await invite(agent, ws.id, { role: 'VIEWER' });

    const res = await preview(email.token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      workspace: { name: 'Acme' },
      inviter: { name: 'Ada Admin' },
      role: 'MEMBER',
      kind: 'email',
    });
    expect((await preview(link.token)).body).toEqual({
      workspace: { name: 'Acme' },
      inviter: { name: 'Ada Admin' },
      role: 'VIEWER',
      kind: 'link',
    });
  });

  it('gives one indistinguishable 404 for unknown, revoked, accepted and expired invites', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const revoked = await invite(agent, ws.id, { role: 'VIEWER' });
    await agent.delete(`${API}/workspaces/${ws.id}/invitations/${revoked.id}`).expect(204);
    const bob = await createUser({ email: 'bob@example.com' });
    const accepted = await invite(agent, ws.id, { email: 'bob@example.com', role: 'VIEWER' });
    expect((await accept(bob, accepted.token)).status).toBe(200);
    const marked = await invite(agent, ws.id, { role: 'VIEWER' });
    await prisma.client.invitation.update({
      where: { id: marked.id },
      data: { status: 'EXPIRED' },
    });
    const timedOut = await invite(agent, ws.id, { role: 'VIEWER' });
    clockOffset = 7 * DAY_MS + 1000;

    for (const token of ['unknown-token', revoked.token, accepted.token, marked.token]) {
      const res = await preview(token);
      expect(res.status).toBe(404);
      expect(res.body).toEqual(notFoundBody);
    }
    const res = await preview(timedOut.token);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(notFoundBody);
  });

  it('is rate limited against token guessing (429)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await preview(`guess-${i}`)).status);
    expect(statuses.slice(0, 10)).toEqual(Array<number>(10).fill(404));
    expect(statuses[10]).toBe(429);
  });
});

describe('POST /invitations/:token/accept', () => {
  it('An email invite accept adds the member with the invited role.', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const bob = await createUser({ email: 'bob@example.com' });
    const { id, token } = await invite(agent, ws.id, { email: 'bob@example.com', role: 'ADMIN' });

    const res = await accept(bob, token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      workspace: { id: ws.id, name: 'Acme', slug: ws.slug, role: 'ADMIN' },
      alreadyMember: false,
      role: 'ADMIN',
    });
    expect(await roleOf(ws.id, bob.id)).toBe('ADMIN');
    const row = await prisma.client.invitation.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: 'ACCEPTED', acceptedById: bob.id });

    // Single use: nobody can accept it again.
    expect((await accept(bob, token)).status).toBe(404);
  });

  it("An invite to an existing account's email attaches to that account.", async () => {
    const existing = await createUser({ email: 'Dana@Example.com', name: 'Dana' });
    const { ws, agent } = await inviterSetup('OWNER');
    const { token } = await invite(agent, ws.id, { email: 'DANA@Example.com', role: 'MEMBER' });
    const users = await prisma.client.user.count();

    expect((await accept(existing, token)).status).toBe(200);
    expect(await prisma.client.user.count()).toBe(users);
    const members = await prisma.client.workspaceMember.findMany({ where: { workspaceId: ws.id } });
    expect(members).toEqual(
      expect.arrayContaining([expect.objectContaining({ userId: existing.id, role: 'MEMBER' })]),
    );
    const listed = await agent.get(`${API}/workspaces/${ws.id}/members`).expect(200);
    expect(listed.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: existing.id, name: 'Dana', email: 'Dana@Example.com' }),
      ]),
    );
  });

  it('A link invite works for several users until revoked.', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const { id, token } = await invite(agent, ws.id, { role: 'VIEWER' });
    const users = await Promise.all([createUser(), createUser(), createUser()]);

    for (const user of users) {
      const res = await accept(user, token);
      expect(res.status).toBe(200);
      expect(res.body.workspace).toMatchObject({ id: ws.id, role: 'VIEWER' });
      expect(await roleOf(ws.id, user.id)).toBe('VIEWER');
    }
    // An unverified account may use a link invite.
    const unverified = await createUser({ emailVerifiedAt: null });
    expect((await accept(unverified, token)).status).toBe(200);
    expect(await statusOf(id)).toBe('PENDING');

    await agent.delete(`${API}/workspaces/${ws.id}/invitations/${id}`).expect(204);
    const late = await createUser();
    const res = await accept(late, token);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(notFoundBody);
    expect(await roleOf(ws.id, late.id)).toBeUndefined();
  });

  it('An expired invite (>7 d) is rejected.', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const bob = await createUser({ email: 'bob@example.com' });
    const email = await invite(agent, ws.id, { email: 'bob@example.com', role: 'MEMBER' });
    const link = await invite(agent, ws.id, { role: 'MEMBER' });

    clockOffset = 7 * DAY_MS - 60_000;
    expect((await preview(link.token)).status).toBe(200);

    clockOffset = 7 * DAY_MS + 1000;
    for (const token of [email.token, link.token]) {
      const res = await accept(bob, token);
      expect(res.status).toBe(404);
      expect(res.body).toEqual(notFoundBody);
    }
    expect(await roleOf(ws.id, bob.id)).toBeUndefined();
    expect(await statusOf(email.id)).toBe('EXPIRED');
    expect(await statusOf(link.id)).toBe('EXPIRED');
  });

  it('refuses an email invite for another address (403 EMAIL_MISMATCH)', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const { id, token } = await invite(agent, ws.id, { email: 'bob@example.com', role: 'MEMBER' });
    const mallory = await createUser({ email: 'mallory@example.com' });

    const res = await accept(mallory, token);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: ErrorCode.FORBIDDEN,
      details: { reason: 'EMAIL_MISMATCH' },
    });
    expect(await roleOf(ws.id, mallory.id)).toBeUndefined();
    expect(await statusOf(id)).toBe('PENDING');
  });

  it('refuses an email invite while the matching email is unverified (403 EMAIL_NOT_VERIFIED)', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const { id, token } = await invite(agent, ws.id, { email: 'bob@example.com', role: 'MEMBER' });
    const squatter = await createUser({ email: 'bob@example.com', emailVerifiedAt: null });

    const res = await accept(squatter, token);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: ErrorCode.FORBIDDEN,
      details: { reason: 'EMAIL_NOT_VERIFIED' },
    });
    expect(await roleOf(ws.id, squatter.id)).toBeUndefined();
    expect(await statusOf(id)).toBe('PENDING');
  });

  it('is a 200 no-op for an existing member: the role does not change and the reply says so', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    const member = await createUser();
    await addMember(ws.id, member.id, 'VIEWER');
    const { id, token } = await invite(agent, ws.id, { role: 'ADMIN' });

    const res = await accept(member, token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      workspace: { id: ws.id, name: 'Acme', slug: ws.slug, role: 'VIEWER' },
      alreadyMember: true,
      role: 'VIEWER',
    });
    expect(await roleOf(ws.id, member.id)).toBe('VIEWER');
    expect(await statusOf(id)).toBe('PENDING'); // a link invite stays usable
  });

  it('marks an email invite ACCEPTED when its invitee joined meanwhile, keeping their role', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    const bob = await createUser({ email: 'bob@example.com' });
    const email = await invite(agent, ws.id, { email: 'bob@example.com', role: 'ADMIN' });
    const link = await invite(agent, ws.id, { role: 'VIEWER' });
    expect((await accept(bob, link.token)).body).toMatchObject({ alreadyMember: false });

    const res = await accept(bob, email.token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ alreadyMember: true, role: 'VIEWER' });
    expect(await roleOf(ws.id, bob.id)).toBe('VIEWER');
    expect(await statusOf(email.id)).toBe('ACCEPTED');
  });

  it('is 404 for an unknown token and requires a session and the CSRF token', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    const { token } = await invite(agent, ws.id, { role: 'VIEWER' });
    const user = await createUser();

    expect((await accept(user, 'unknown-token')).status).toBe(404);
    expect(
      (await request(app.getHttpServer()).post(`${API}/invitations/${token}/accept`)).status,
    ).toBe(401);
    expect(
      (
        await (
          await agentFor(user)
        )
          .post(`${API}/invitations/${token}/accept`)
          .unset('X-CSRF-Token')
      ).status,
    ).toBe(403);
    expect(await roleOf(ws.id, user.id)).toBeUndefined();
  });

  it('is rate limited against token guessing (429)', async () => {
    const agent = await agentFor(await createUser());
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await agent.post(`${API}/invitations/guess-${i}/accept`)).status);
    }
    expect(statuses.slice(0, 10)).toEqual(Array<number>(10).fill(404));
    expect(statuses[10]).toBe(429);
  });
});

describe('an invite whose inviter lost the authority to invite', () => {
  /** 'Acme' with an Owner and an Admin inviter, the Admin's link, Admin-role and email invites. */
  async function adminInvites() {
    const { inviter, ws, agent } = await inviterSetup('ADMIN');
    const owner = await createUser();
    await addMember(ws.id, owner.id, 'OWNER');
    const bob = await createUser({ email: 'bob@example.com' });
    const invites = [
      await invite(agent, ws.id, { role: 'MEMBER' }),
      await invite(agent, ws.id, { role: 'ADMIN' }),
      await invite(agent, ws.id, { email: 'bob@example.com', role: 'VIEWER' }),
    ];
    return { inviter, owner: await agentFor(owner), ws, agent, bob, invites };
  }

  /** Preview and accept both give the one indistinguishable 404, and nobody joins. */
  async function expectInvalid(
    invites: { id: string; token: string }[],
    bob: { id: string },
    workspaceId: string,
  ) {
    for (const { id, token } of invites) {
      const previewed = await preview(token);
      expect(previewed.status).toBe(404);
      expect(previewed.body).toEqual(notFoundBody);
      const accepted = await accept(bob, token);
      expect(accepted.status).toBe(404);
      expect(accepted.body).toEqual(notFoundBody);
      expect(await statusOf(id)).toBe('PENDING');
    }
    expect(await roleOf(workspaceId, bob.id)).toBeUndefined();
  }

  it('is invalid once the inviter is removed from the workspace', async () => {
    const { inviter, owner, ws, bob, invites } = await adminInvites();
    await owner.delete(`${API}/workspaces/${ws.id}/members/${inviter.id}`).expect(204);
    await expectInvalid(invites, bob, ws.id);
  });

  it('is invalid once the inviter leaves the workspace', async () => {
    const { inviter, agent, ws, bob, invites } = await adminInvites();
    await agent.delete(`${API}/workspaces/${ws.id}/members/${inviter.id}`).expect(204);
    await expectInvalid(invites, bob, ws.id);
  });

  it.each(['MEMBER', 'VIEWER'] as const)(
    'is invalid once the inviter is demoted to %s (an ADMIN invite included)',
    async (role) => {
      const { inviter, owner, ws, bob, invites } = await adminInvites();
      await owner
        .patch(`${API}/workspaces/${ws.id}/members/${inviter.id}`)
        .send({ role })
        .expect(200);
      await expectInvalid(invites, bob, ws.id);
    },
  );

  it('has no role that may invite but not invite Admins, so "lost only inviteAdmin" cannot happen', () => {
    // The ADMIN-invite rule (inviter lacks inviteAdmin → 404) is enforced, but unreachable with
    // today's matrix: every role with `workspace.members.invite` also has `inviteAdmin`.
    const roles = Object.keys(workspacePermissions) as WorkspaceRole[];
    expect(
      roles.filter(
        (role) =>
          hasWorkspacePermission(role, 'workspace.members.invite') &&
          !hasWorkspacePermission(role, 'workspace.members.inviteAdmin'),
      ),
    ).toEqual([]);
  });

  it('is invalid once the inviter deletes their account', async () => {
    const { agent, ws, bob, invites } = await adminInvites();
    await agent.delete(`${API}/me`).expect(204);
    await expectInvalid(invites, bob, ws.id);
  });

  it('is invalid when the inviter account is marked deleted, even with its member row left', async () => {
    const { inviter, ws, bob, invites } = await adminInvites();
    await prisma.client.user.update({ where: { id: inviter.id }, data: { deletedAt: new Date() } });
    await expectInvalid(invites, bob, ws.id);
  });

  it('works again for an inviter who keeps the permission (an Owner promoted from Admin)', async () => {
    const { inviter, owner, ws, bob, invites } = await adminInvites();
    await owner
      .patch(`${API}/workspaces/${ws.id}/members/${inviter.id}`)
      .send({ role: 'OWNER' })
      .expect(200);
    expect((await preview(invites[1]!.token)).status).toBe(200);
    expect((await accept(bob, invites[1]!.token)).body).toMatchObject({ role: 'ADMIN' });
  });
});

describe('POST /invitations/:token/accept (races)', () => {
  it('refuses (401) an account deleted while the accept waited for its user row', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const { token } = await invite(agent, ws.id, { role: 'MEMBER' });
    const user = await createUser();
    const userAgent = await agentFor(user);

    let pending: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // DELETE /me in flight: it holds the user row FOR UPDATE and marks the account deleted.
        await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${user.id}::uuid FOR UPDATE`;
        await tx.user.update({ where: { id: user.id }, data: { deletedAt: new Date() } });
        pending = userAgent.post(`${API}/invitations/${token}/accept`).then((r) => r);
        await waitForLockWaiter(1, '%"User"%');
      },
      { timeout: 15_000 },
    );
    const res = await pending!;
    expect(res.status).toBe(401);
    expect(await roleOf(ws.id, user.id)).toBeUndefined();
  });

  it('is 404 when the invite is revoked while the accept waits for it', async () => {
    const { ws, agent } = await inviterSetup('ADMIN');
    const { id, token } = await invite(agent, ws.id, { role: 'MEMBER' });
    const user = await createUser();
    const userAgent = await agentFor(user);

    let pending: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        await tx.invitation.update({ where: { id }, data: { status: 'REVOKED' } });
        pending = userAgent.post(`${API}/invitations/${token}/accept`).then((r) => r);
        await waitForLockWaiter(1, '%Invitation%');
      },
      { timeout: 15_000 },
    );
    expect((await pending!).status).toBe(404);
    expect(await roleOf(ws.id, user.id)).toBeUndefined();
  });

  it('waits for a workspace delete holding the workspace row, then is 404 (no deadlock)', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    const { token } = await invite(agent, ws.id, { role: 'MEMBER' });
    const user = await createUser();
    const userAgent = await agentFor(user);

    let pending: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // DELETE /workspaces/:wid in flight: the workspace row first, then the cascade.
        await tx.$queryRaw`SELECT 1 FROM "Workspace" WHERE "id" = ${ws.id}::uuid FOR UPDATE`;
        pending = userAgent.post(`${API}/invitations/${token}/accept`).then((r) => r);
        await waitForLockWaiter(1, '%Workspace%');
        await tx.workspace.delete({ where: { id: ws.id } });
      },
      { timeout: 15_000 },
    );
    expect((await pending!).status).toBe(404);
    expect(await prisma.client.workspaceMember.count({ where: { userId: user.id } })).toBe(0);
  });

  it('holds the workspace row, so a workspace delete waits and then removes the new member', async () => {
    const { ws, agent } = await inviterSetup('OWNER');
    const { token } = await invite(agent, ws.id, { role: 'MEMBER' });
    const user = await createUser();
    const userAgent = await agentFor(user);

    let deleteWs: Promise<request.Response> | undefined;
    let accepted: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // Holds the invited user's row, so the accept stops after locking workspace and invite.
        await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${user.id}::uuid FOR UPDATE`;
        accepted = userAgent.post(`${API}/invitations/${token}/accept`).then((r) => r);
        await waitForLockWaiter(1, '%"User"%');
        deleteWs = agent
          .delete(`${API}/workspaces/${ws.id}`)
          .send({ confirm: 'Acme' })
          .then((r) => r);
        await waitForLockWaiter(1, '%"Workspace"%FOR UPDATE%');
      },
      { timeout: 15_000 },
    );
    expect((await accepted!).status).toBe(200);
    expect((await deleteWs!).status).toBe(204);
    expect(await prisma.client.workspace.count({ where: { id: ws.id } })).toBe(0);
    expect(await prisma.client.workspaceMember.count({ where: { userId: user.id } })).toBe(0);
  });
});

describe('POST /invitations/:token/accept vs the inviter losing access (races)', () => {
  /** An Admin's link invite to 'Acme' (which has an Owner) and a user about to accept it. */
  async function raceSetup() {
    const { inviter, ws, agent } = await inviterSetup('ADMIN');
    const owner = await createUser();
    await addMember(ws.id, owner.id, 'OWNER');
    const { token } = await invite(agent, ws.id, { role: 'MEMBER' });
    const user = await createUser();
    return { inviter, ws, agent, owner: await agentFor(owner), token, user };
  }

  /**
   * Parks an accept on its last statement (the membership insert), when it already holds the
   * inviter's member row: an uncommitted row for the same (workspace, user) blocks the insert.
   * Runs `during` meanwhile, then rolls that row back and returns the accept's response.
   */
  async function withAcceptParkedOnInsert(
    user: { id: string },
    workspaceId: string,
    token: string,
    during: () => Promise<void>,
  ): Promise<request.Response> {
    const userAgent = await agentFor(user);
    let pending: Promise<request.Response> | undefined;
    const rollback = new Error('rollback');
    await prisma.client
      .$transaction(
        async (tx) => {
          await tx.workspaceMember.create({
            data: { workspaceId, userId: user.id, role: 'VIEWER' },
          });
          pending = userAgent.post(`${API}/invitations/${token}/accept`).then((r) => r);
          await waitForLockWaiter(1, '%INSERT INTO%WorkspaceMember%');
          await during();
          throw rollback;
        },
        { timeout: 15_000 },
      )
      .catch((err: unknown) => {
        if (err !== rollback) throw err;
      });
    return pending!;
  }

  it('a removal committed first makes the waiting accept 404', async () => {
    const { inviter, ws, token, user } = await raceSetup();
    const userAgent = await agentFor(user);

    let pending: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // The member removal (or leave) in flight: it holds the inviter's row FOR UPDATE.
        await tx.$queryRaw`
          SELECT 1 FROM "WorkspaceMember"
          WHERE "workspaceId" = ${ws.id}::uuid AND "userId" = ${inviter.id}::uuid FOR UPDATE`;
        await tx.workspaceMember.delete({
          where: { workspaceId_userId: { workspaceId: ws.id, userId: inviter.id } },
        });
        pending = userAgent.post(`${API}/invitations/${token}/accept`).then((r) => r);
        await waitForLockWaiter(1, '%WorkspaceMember%FOR SHARE%');
      },
      { timeout: 15_000 },
    );
    const res = await pending!;
    expect(res.status).toBe(404);
    expect(res.body).toEqual(notFoundBody);
    expect(await roleOf(ws.id, user.id)).toBeUndefined();
  });

  it('an accept holding the inviter row makes a removal wait; both succeed, no deadlock', async () => {
    const { inviter, ws, owner, token, user } = await raceSetup();
    let removal: Promise<request.Response> | undefined;
    const accepted = await withAcceptParkedOnInsert(user, ws.id, token, async () => {
      removal = owner.delete(`${API}/workspaces/${ws.id}/members/${inviter.id}`).then((r) => r);
      await waitForLockWaiter(1, '%WorkspaceMember%FOR UPDATE%');
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ alreadyMember: false, role: 'MEMBER' });
    expect((await removal!).status).toBe(204);
    expect(await roleOf(ws.id, user.id)).toBe('MEMBER');
    expect(await roleOf(ws.id, inviter.id)).toBeUndefined();
  });

  it("an accept holding the inviter row makes the inviter's DELETE /me wait; no deadlock", async () => {
    const { inviter, ws, agent, token, user } = await raceSetup();
    let deletion: Promise<request.Response> | undefined;
    const accepted = await withAcceptParkedOnInsert(user, ws.id, token, async () => {
      deletion = agent.delete(`${API}/me`).then((r) => r);
      await waitForLockWaiter(1, '%WorkspaceMember%FOR UPDATE%');
    });
    expect(accepted.status).toBe(200);
    expect((await deletion!).status).toBe(204);
    expect(await roleOf(ws.id, user.id)).toBe('MEMBER');
    expect(
      (await prisma.client.user.findUniqueOrThrow({ where: { id: inviter.id } })).deletedAt,
    ).toBeInstanceOf(Date);
  });

  it("an existing member's DELETE /me while they accept an Owner's invite does not deadlock", async () => {
    // Ids fixed so the member's own row sorts before the Owner's in DELETE /me's lock statement.
    const member = await createUser({ id: '00000000-0000-4000-8000-000000000001' });
    const owner = await createUser({ id: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
    const ws = await createWorkspace({ name: 'Acme', createdById: owner.id });
    await addMember(ws.id, owner.id, 'OWNER');
    await addMember(ws.id, member.id, 'VIEWER');
    const { token } = await invite(await agentFor(owner), ws.id, { role: 'MEMBER' });
    const memberAgent = await agentFor(member);

    let deletion: Promise<request.Response> | undefined;
    let accepted: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT 1 FROM "WorkspaceMember"
          WHERE "workspaceId" = ${ws.id}::uuid AND "userId" = ${member.id}::uuid FOR UPDATE`;
        // DELETE /me holds the member's user row and waits in its member lock statement...
        deletion = memberAgent.delete(`${API}/me`).then((r) => r);
        await waitForLockWaiter(1, '%WorkspaceMember%FOR UPDATE%');
        // ...so the accept, which takes that user row before the Owner's (inviter's) member row,
        // waits for it without holding a row DELETE /me still needs.
        accepted = memberAgent.post(`${API}/invitations/${token}/accept`).then((r) => r);
        await waitForLockWaiter(1, '%"User"%FOR SHARE%');
      },
      { timeout: 15_000 },
    );
    expect((await deletion!).status).toBe(204);
    expect((await accepted!).status).toBe(401);
    expect(await roleOf(ws.id, member.id)).toBeUndefined();
  });

  it("the accepting user's DELETE /me, waiting on their user row, does not deadlock with the accept", async () => {
    const { ws, token, user } = await raceSetup();
    const userAgent = await agentFor(user);
    let deletion: Promise<request.Response> | undefined;
    const accepted = await withAcceptParkedOnInsert(user, ws.id, token, async () => {
      deletion = userAgent.delete(`${API}/me`).then((r) => r);
      await waitForLockWaiter(1, '%"User"%FOR UPDATE%');
    });
    expect(accepted.status).toBe(200);
    expect((await deletion!).status).toBe(204);
    // The deletion waited for the accept, then removed the new membership too.
    expect(await roleOf(ws.id, user.id)).toBeUndefined();
  });
});

describe('POST /workspaces/:wid/invitations (races)', () => {
  it('does not deadlock with the inviter deleting their account at the same time', async () => {
    const { inviter, ws, agent } = await inviterSetup('ADMIN');
    await addMember(ws.id, (await createUser()).id, 'OWNER');
    const email = 'race@example.com';

    let invited: Promise<request.Response> | undefined;
    let deleted: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // Parks the invite on its per-address lock, after it has taken its row locks...
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtextextended(${`invite:${ws.id}:${email}`}, 0))`;
        invited = agent
          .post(`${API}/workspaces/${ws.id}/invitations`)
          .send({ email, role: 'MEMBER' })
          .then((r) => r);
        await waitForLockWaiter(1, '%pg_advisory_xact_lock%');
        // ...while DELETE /me starts and blocks on one of them.
        deleted = agent.delete(`${API}/me`).then((r) => r);
        await waitForLockWaiter(2, '%');
      },
      { timeout: 15_000 },
    );

    // The invite finishes first, then the account deletion; neither is aborted by a deadlock.
    expect((await invited!).status).toBe(201);
    expect((await deleted!).status).toBe(204);
    expect(
      (await prisma.client.user.findUniqueOrThrow({ where: { id: inviter.id } })).deletedAt,
    ).toBeInstanceOf(Date);
  });
});

describe('expireInvitations (races)', () => {
  it('does not deadlock with deleting the workspace of several expired invites', async () => {
    const { inviter, ws } = await inviterSetup('ADMIN');
    const owner = await createUser();
    await addMember(ws.id, owner.id, 'OWNER');
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const created = await prisma.client.invitation.create({
        data: {
          workspaceId: ws.id,
          role: 'MEMBER',
          tokenHash: sha256(randomUUID()),
          invitedById: inviter.id,
          expiresAt: new Date(Date.now() - 60_000),
        },
      });
      ids.push(created.id);
    }
    const [low, high] = ids.sort();
    // A plain scan (the expiry's UPDATE) now meets `high` first; `ORDER BY "id"` takes `low` first.
    await rewriteInvitation(low!);
    expect(await invitationScanOrder(ws.id)).toEqual([high, low]);
    const ownerAgent = await agentFor(owner);

    let expired: Promise<number> | undefined;
    let deletion: Promise<request.Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // Parks the expiry on `high`...
        await tx.$queryRaw`SELECT 1 FROM "Invitation" WHERE "id" = ${high}::uuid FOR UPDATE`;
        expired = expireInvitations(prisma.client, new Date());
        await waitForLockWaiter(1, '%Invitation%');
        // ...while the deletion queues behind it: it must not hold `low` while the expiry needs it.
        deletion = ownerAgent
          .delete(`${API}/workspaces/${ws.id}`)
          .send({ confirm: 'Acme' })
          .then((r) => r);
        await waitForLockWaiter(2, '%');
      },
      { timeout: 15_000 },
    );

    expect(await expired!).toBe(2);
    expect((await deletion!).status).toBe(204);
    expect(await prisma.client.invitation.count()).toBe(0);
  });
});
