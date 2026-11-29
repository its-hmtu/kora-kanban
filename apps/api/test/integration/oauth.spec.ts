import { randomUUID } from 'node:crypto';
import { Controller, Get, Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CurrentUser } from '../../src/common/decorators/current-user.decorator';
import { APP_CONFIG } from '../../src/infra/config/config.module';
import type { Env } from '../../src/infra/config/env';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import type { AuthUser } from '../../src/modules/auth/auth.types';
import {
  OAuthCodeRejectedError,
  OAuthProviderClient,
  type OAuthProfile,
  type OAuthProvider,
} from '../../src/modules/auth/oauth/oauth-provider.client';
import { CLOCK, type Clock } from '../../src/modules/auth/session.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  WORKSPACE_ACCESS_CHANGED_EVENT,
  WorkspaceAccessChangedEvent,
} from '../../src/modules/workspaces/workspace-access-changed.event';
import { invitationScanOrder, rewriteInvitation, waitForLockWaiter } from '../setup/db-locks';
import {
  addBoardMember,
  addMember,
  createBoard,
  createUser,
  createWorkspace,
} from '../setup/factories';
import { agentFor, closeHarness, createTestApp, getPrisma, resetDb } from '../setup/test-app';

/** A signed-in-only probe: 200 with the user id, or 401 when the session is not valid. */
@Controller('t')
class ProbeController {
  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return { id: user.id };
  }
}

interface Grant {
  provider: OAuthProvider;
  codeVerifier?: string;
  profile: OAuthProfile;
}

/**
 * Stands in for Google/GitHub at the OAuthProviderClient boundary. Like a real provider, a code
 * is bound to the authorization request it answers (including its PKCE verifier) and is single
 * use.
 */
class FakeProviders implements Pick<
  OAuthProviderClient,
  'isEnabled' | 'usesPkce' | 'createAuthorizationUrl' | 'fetchProfile'
> {
  enabled = new Set<OAuthProvider>(['google', 'github']);
  failProfileFetch = false;
  /** Code exchanges attempted; a callback that fails the cookie/state checks must not make one. */
  exchanges = 0;
  private readonly requests = new Map<string, { provider: OAuthProvider; codeVerifier?: string }>();
  private readonly codes = new Map<string, Grant>();

  isEnabled(provider: OAuthProvider): boolean {
    return this.enabled.has(provider);
  }

  usesPkce(provider: OAuthProvider): boolean {
    return provider === 'google';
  }

  createAuthorizationUrl(provider: OAuthProvider, state: string, codeVerifier?: string): URL {
    this.requests.set(state, { provider, codeVerifier });
    const url = new URL(`https://${provider}.provider.test/authorize`);
    url.searchParams.set('state', state);
    return url;
  }

  /** The user approves the authorization request identified by `state`; returns its code. */
  approve(state: string, profile: OAuthProfile): string {
    const req = this.requests.get(state);
    if (!req) throw new Error(`no authorization request for state ${state}`);
    const code = randomUUID();
    this.codes.set(code, { ...req, profile });
    return code;
  }

  fetchProfile(
    provider: OAuthProvider,
    code: string,
    codeVerifier?: string,
  ): Promise<OAuthProfile> {
    this.exchanges++;
    const grant = this.codes.get(code);
    this.codes.delete(code);
    if (this.failProfileFetch) return Promise.reject(new Error('provider API is down'));
    if (!grant || grant.provider !== provider || grant.codeVerifier !== codeVerifier) {
      return Promise.reject(new OAuthCodeRejectedError('invalid_grant'));
    }
    return Promise.resolve(grant.profile);
  }
}

const API = '/api/v1';
const MINUTE = 60_000;

const providers = new FakeProviders();
let clockOffset = 0;
const clock: Clock = { now: () => new Date(Date.now() + clockOffset) };

let app: NestExpressApplication;
let prisma: PrismaService;
let appUrl: string;

beforeAll(async () => {
  app = await createTestApp({
    controllers: [ProbeController],
    overrides: [
      { provide: OAuthProviderClient, useValue: providers },
      { provide: CLOCK, useValue: clock },
    ],
  });
  prisma = await getPrisma();
  appUrl = app.get<Env>(APP_CONFIG).APP_URL.replace(/\/+$/, '');
});
beforeEach(async () => {
  clockOffset = 0;
  providers.enabled = new Set(['google', 'github']);
  providers.failProfileFetch = false;
  providers.exchanges = 0;
  await resetDb();
});
afterAll(closeHarness);

function setCookies(res: Response, name: string): string[] {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  return (raw ?? []).filter((c) => c.startsWith(`${name}=`));
}
function cookieValue(res: Response, name: string): string | undefined {
  return setCookies(res, name)[0]
    ?.split(';')[0]!
    .slice(name.length + 1);
}
function expectOAuthCookieCleared(res: Response): void {
  const [cleared] = setCookies(res, 'kora_oauth');
  expect(cleared).toMatch(/^kora_oauth=;/);
  expect(cleared).toContain('Path=/api/v1/auth/oauth');
  expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
}

const profile = (overrides: Partial<OAuthProfile> = {}): OAuthProfile => ({
  providerUserId: randomUUID(),
  email: `oauth.${randomUUID().slice(0, 8)}@example.com`,
  emailVerified: true,
  name: 'Ada Lovelace',
  ...overrides,
});

/** Starts the flow in `agent` (a browser) and returns the state the provider received. */
async function start(agent: request.Agent, provider: OAuthProvider, next?: string) {
  const res = await agent
    .get(`${API}/auth/oauth/${provider}`)
    .query(next === undefined ? {} : { next })
    .expect(302);
  const state = new URL(res.headers.location as string).searchParams.get('state');
  if (!state) throw new Error('no state in provider redirect');
  return { res, state };
}

const callback = (agent: request.Agent, provider: OAuthProvider, query: Record<string, string>) =>
  agent.get(`${API}/auth/oauth/${provider}/callback`).query(query);

/** A full successful-looking round trip: start, the user approves, the provider calls back. */
async function signInWith(provider: OAuthProvider, p: OAuthProfile, next?: string) {
  const agent = request.agent(app.getHttpServer());
  const { state } = await start(agent, provider, next);
  const code = providers.approve(state, p);
  const res = await callback(agent, provider, { code, state });
  return { agent, res };
}

const whoAmI = (agent: request.Agent) => agent.get(`${API}/t/me`);

describe('GET /auth/oauth/:provider', () => {
  it('redirects to the provider and stores the flow in a signed, short-lived kora_oauth cookie', async () => {
    const agent = request.agent(app.getHttpServer());
    const { res, state } = await start(agent, 'google');
    expect(res.headers.location).toMatch(/^https:\/\/google\.provider\.test\/authorize\?/);
    expect(state.length).toBeGreaterThanOrEqual(32);
    const [cookie] = setCookies(res, 'kora_oauth');
    expect(cookie).toContain('Path=/api/v1/auth/oauth');
    expect(cookie).toContain('Max-Age=600');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('uses a fresh state for every flow', async () => {
    const a = await start(request.agent(app.getHttpServer()), 'github');
    const b = await start(request.agent(app.getHttpServer()), 'github');
    expect(a.state).not.toBe(b.state);
  });

  it('redirects to the login page for an unknown provider or one without configured credentials', async () => {
    const agent = request.agent(app.getHttpServer());
    const login = `${appUrl}/login?error=oauth_failed`;
    const unknown = await agent.get(`${API}/auth/oauth/twitter`).expect(302);
    expect(unknown.headers.location).toBe(login);
    expect(unknown.body).toEqual({});
    providers.enabled.delete('github');
    const disabled = await agent.get(`${API}/auth/oauth/github`).expect(302);
    expect(disabled.headers.location).toBe(login);
    expect(setCookies(disabled, 'kora_oauth')).toEqual([]);
    const cb = await agent.get(`${API}/auth/oauth/github/callback?code=x&state=y`).expect(302);
    expect(cb.headers.location).toBe(login);
    expectOAuthCookieCleared(cb);
  });
});

describe('GET /auth/oauth/providers', () => {
  it('lists only the configured providers, publicly (no session, no CSRF)', async () => {
    const agent = request.agent(app.getHttpServer());
    const both = await agent.get(`${API}/auth/oauth/providers`).expect(200);
    expect(both.body).toEqual({ providers: ['google', 'github'] });

    providers.enabled.delete('github');
    const one = await agent.get(`${API}/auth/oauth/providers`).expect(200);
    expect(one.body).toEqual({ providers: ['google'] });

    providers.enabled.clear();
    const none = await agent.get(`${API}/auth/oauth/providers`).expect(200);
    expect(none.body).toEqual({ providers: [] });
  });
});

describe('GET /auth/oauth/:provider/callback — sign-in and linking', () => {
  it('first Google login creates a verified, password-less user and signs them in', async () => {
    const p = profile({ name: 'Grace Hopper' });
    const { agent, res } = await signInWith('google', p);

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${appUrl}/`);
    expect(cookieValue(res, 'kora_sid')).toBeTruthy();
    expect(cookieValue(res, 'kora_csrf')).toBeTruthy();
    expectOAuthCookieCleared(res);

    const users = await prisma.client.user.findMany({ include: { oauthAccounts: true } });
    expect(users).toHaveLength(1);
    const [user] = users;
    expect(user).toMatchObject({ email: p.email, name: 'Grace Hopper', passwordHash: null });
    expect(user!.emailVerifiedAt).toBeInstanceOf(Date);
    expect(user!.oauthAccounts).toEqual([
      expect.objectContaining({
        provider: 'google',
        providerUserId: p.providerUserId,
        email: p.email,
        emailVerified: true,
      }),
    ]);
    expect((await whoAmI(agent).expect(200)).body).toEqual({ id: user!.id });
  });

  it('names a new user after the email local part when the provider gives no name', async () => {
    const local = 'x'.repeat(120);
    await signInWith('github', profile({ name: null, email: `${local}@example.com` }));
    const user = await prisma.client.user.findFirstOrThrow();
    expect(user.name).toBe('x'.repeat(100));
  });

  it('a returning OAuth user signs in to the same account', async () => {
    const p = profile();
    await signInWith('google', p);
    const { agent, res } = await signInWith('google', p);
    expect(res.headers.location).toBe(`${appUrl}/`);
    expect(await prisma.client.user.count()).toBe(1);
    expect(await prisma.client.oAuthAccount.count()).toBe(1);
    await whoAmI(agent).expect(200);
  });

  it('GitHub with a verified email matching a verified password account links it and creates no user (FR-003)', async () => {
    const existing = await createUser({ passwordHash: 'argon2-hash' });
    const otherDevice = await agentFor(existing);
    const p = profile({ email: existing.email.toUpperCase() });

    const { agent, res } = await signInWith('github', p);

    expect(res.headers.location).toBe(`${appUrl}/`);
    expect(await prisma.client.user.count()).toBe(1);
    const account = await prisma.client.oAuthAccount.findFirstOrThrow();
    expect(account).toMatchObject({
      userId: existing.id,
      provider: 'github',
      providerUserId: p.providerUserId,
      emailVerified: true,
    });
    const after = await prisma.client.user.findUniqueOrThrow({ where: { id: existing.id } });
    expect(after.passwordHash).toBe('argon2-hash');
    expect(after.emailVerifiedAt).toEqual(existing.emailVerifiedAt);
    expect((await whoAmI(agent).expect(200)).body).toEqual({ id: existing.id });
    await whoAmI(otherDevice).expect(200); // a verified owner's other sessions are kept
  });

  it('a verified provider email matching an UNVERIFIED account takes it over safely (pre-account-takeover defence)', async () => {
    // Someone registered the victim's email with a password but never verified it.
    const squatter = await createUser({ emailVerifiedAt: null, passwordHash: 'attacker-hash' });
    const squatterSession = await agentFor(squatter);

    const { agent, res } = await signInWith('github', profile({ email: squatter.email }));

    expect(res.headers.location).toBe(`${appUrl}/`);
    expect(await prisma.client.user.count()).toBe(1);
    const user = await prisma.client.user.findUniqueOrThrow({ where: { id: squatter.id } });
    expect(user.passwordHash).toBeNull();
    expect(user.emailVerifiedAt).toBeInstanceOf(Date);
    expect(await prisma.client.oAuthAccount.count({ where: { userId: squatter.id } })).toBe(1);
    await whoAmI(squatterSession).expect(401);
    await whoAmI(agent).expect(200);
    expect(await prisma.client.session.count({ where: { userId: squatter.id } })).toBe(1);
  });

  it('an unverified provider email is not auto-linked and signs nobody in', async () => {
    const existing = await createUser({ passwordHash: 'argon2-hash' });
    const { res } = await signInWith(
      'github',
      profile({ email: existing.email, emailVerified: false }),
    );

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${appUrl}/login?error=oauth_email_unverified`);
    expect(setCookies(res, 'kora_sid')).toEqual([]);
    expectOAuthCookieCleared(res);
    expect(await prisma.client.oAuthAccount.count()).toBe(0);
    expect(await prisma.client.session.count()).toBe(0);
    const after = await prisma.client.user.findUniqueOrThrow({ where: { id: existing.id } });
    expect(after.passwordHash).toBe('argon2-hash');
  });

  it('an unverified or missing provider email never creates a user', async () => {
    const a = await signInWith('google', profile({ emailVerified: false }));
    const b = await signInWith('github', profile({ email: null, emailVerified: false }));
    for (const { res } of [a, b]) {
      expect(res.headers.location).toBe(`${appUrl}/login?error=oauth_email_unverified`);
    }
    expect(await prisma.client.user.count()).toBe(0);
  });

  it('an already-linked account signs in even if the provider now reports the email unverified', async () => {
    const p = profile();
    await signInWith('github', p);
    const { agent, res } = await signInWith('github', { ...p, emailVerified: false });
    expect(res.headers.location).toBe(`${appUrl}/`);
    await whoAmI(agent).expect(200);
  });

  it('never signs in a soft-deleted user, whether linked or matched by email', async () => {
    const p = profile();
    await signInWith('google', p);
    await prisma.client.user.updateMany({ data: { deletedAt: new Date() } });
    await prisma.client.session.deleteMany();
    const linked = await signInWith('google', p);
    expect(linked.res.headers.location).toBe(`${appUrl}/login?error=oauth_failed`);

    const deleted = await createUser({ deletedAt: new Date() });
    const byEmail = await signInWith('github', profile({ email: deleted.email }));
    expect(byEmail.res.headers.location).toBe(`${appUrl}/login?error=oauth_failed`);
    expect(await prisma.client.oAuthAccount.count({ where: { userId: deleted.id } })).toBe(0);
    expect(await prisma.client.session.count()).toBe(0);
  });

  it('after account deletion the same provider account and email start a brand-new user', async () => {
    const p = profile();
    const first = await signInWith('google', p);
    const oldUser = await prisma.client.user.findUniqueOrThrow({ where: { email: p.email! } });
    const token = cookieValue(first.res, 'kora_csrf')!;
    await first.agent
      .delete(`${API}/me`)
      .set('Origin', appUrl)
      .set('X-CSRF-Token', token)
      .expect(204);

    const second = await signInWith('google', p);
    expect(second.res.headers.location).toBe(`${appUrl}/`);
    const created = await prisma.client.user.findUniqueOrThrow({ where: { email: p.email! } });
    expect(created.id).not.toBe(oldUser.id);
    expect(created.deletedAt).toBeNull();
    expect(
      await prisma.client.oAuthAccount.findMany({ where: { provider: 'google' } }),
    ).toMatchObject([{ userId: created.id }]);
    expect((await whoAmI(second.agent)).body).toEqual({ id: created.id });
  });

  it('refuses a provider email on the reserved .invalid TLD: no user, no link', async () => {
    const squat = await signInWith('github', profile({ email: 'deleted+x@Deleted.INVALID' }));
    expect(squat.res.headers.location).toBe(`${appUrl}/login?error=oauth_failed`);
    expect(await prisma.client.user.count()).toBe(0);
    expect(await prisma.client.oAuthAccount.count()).toBe(0);
    expect(await prisma.client.session.count()).toBe(0);
  });

  it('concurrent first logins for the same provider account end with one user', async () => {
    const p = profile();
    const results = await Promise.all([signInWith('google', p), signInWith('google', p)]);
    for (const { res } of results) expect(res.headers.location).toBe(`${appUrl}/`);
    expect(await prisma.client.user.count()).toBe(1);
    expect(await prisma.client.oAuthAccount.count()).toBe(1);
  });

  it('redirects to a safe `next` path and ignores an unsafe one', async () => {
    const safe = await signInWith('google', profile(), '/b/123?card=9');
    expect(safe.res.headers.location).toBe(`${appUrl}/b/123?card=9`);
    for (const next of ['//evil.example/', '/\\evil.example', 'https://evil.example/']) {
      const unsafe = await signInWith('google', profile(), next);
      expect(unsafe.res.headers.location).toBe(`${appUrl}/`);
    }
  });

  it('replaces the session the browser already had', async () => {
    const p = profile();
    const { agent } = await signInWith('google', p);
    const before = await prisma.client.session.findFirstOrThrow();
    const { state } = await start(agent, 'google');
    await callback(agent, 'google', { code: providers.approve(state, p), state }).expect(302);
    const sessions = await prisma.client.session.findMany();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.id).not.toBe(before.id);
  });
});

describe('GET /auth/oauth/:provider/callback — rejected flows', () => {
  /** Every failure is a browser redirect to the login page: never JSON, never a session. */
  const expectLoginRedirect = (res: Response, error = 'oauth_failed') => {
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${appUrl}/login?error=${error}`);
    expect(res.body).toEqual({});
    expectOAuthCookieCleared(res);
    expect(setCookies(res, 'kora_sid')).toEqual([]);
    expect(setCookies(res, 'kora_csrf')).toEqual([]);
  };

  it('a state mismatch → login redirect and nothing is created', async () => {
    const agent = request.agent(app.getHttpServer());
    const { state } = await start(agent, 'google');
    const code = providers.approve(state, profile());
    const res = await callback(agent, 'google', { code, state: 'forged-state' });
    expectLoginRedirect(res);
    expect(providers.exchanges).toBe(0);
    expect(await prisma.client.user.count()).toBe(0);
  });

  it('a PKCE mismatch (a code issued to another flow) → login redirect', async () => {
    const victim = request.agent(app.getHttpServer());
    const { state: victimState } = await start(victim, 'google');
    const attacker = request.agent(app.getHttpServer());
    const { state: attackerState } = await start(attacker, 'google');
    const injectedCode = providers.approve(attackerState, profile());

    const res = await callback(victim, 'google', { code: injectedCode, state: victimState });
    expectLoginRedirect(res);
    expect(await prisma.client.user.count()).toBe(0);
  });

  it('a missing, forged, expired or other-provider kora_oauth cookie → login redirect', async () => {
    const fresh = request.agent(app.getHttpServer());
    expectLoginRedirect(await callback(fresh, 'google', { code: 'c', state: 's' }));

    const forged = request.agent(app.getHttpServer());
    const { state } = await start(forged, 'github');
    const forgedRes = await request(app.getHttpServer())
      .get(`${API}/auth/oauth/github/callback`)
      .query({ code: providers.approve(state, profile()), state })
      .set(
        'Cookie',
        `kora_oauth=${Buffer.from(JSON.stringify({ state })).toString('base64url')}.AAAA`,
      );
    expectLoginRedirect(forgedRes);

    const late = request.agent(app.getHttpServer());
    const lateFlow = await start(late, 'github');
    clockOffset = 11 * MINUTE;
    expectLoginRedirect(
      await callback(late, 'github', {
        code: providers.approve(lateFlow.state, profile()),
        state: lateFlow.state,
      }),
    );
    clockOffset = 0;

    const crossed = request.agent(app.getHttpServer());
    const ghFlow = await start(crossed, 'github');
    expectLoginRedirect(
      await callback(crossed, 'google', {
        code: providers.approve(ghFlow.state, profile()),
        state: ghFlow.state,
      }),
    );
    expect(providers.exchanges).toBe(0); // all rejected before the code was ever used
    expect(await prisma.client.user.count()).toBe(0);
  });

  it('a replayed callback → login redirect (the cookie is single-use)', async () => {
    const agent = request.agent(app.getHttpServer());
    const { state } = await start(agent, 'github');
    const code = providers.approve(state, profile());
    await callback(agent, 'github', { code, state }).expect(302);
    expectLoginRedirect(await callback(agent, 'github', { code, state }));
  });

  it('a missing or repeated code/state parameter → login redirect', async () => {
    const agent = request.agent(app.getHttpServer());
    const { state } = await start(agent, 'github');
    expectLoginRedirect(await callback(agent, 'github', { state }));
    const again = request.agent(app.getHttpServer());
    const flow = await start(again, 'github');
    expectLoginRedirect(
      await again.get(
        `${API}/auth/oauth/github/callback?state=${flow.state}&state=${flow.state}&code=x`,
      ),
    );
  });

  it('a provider error (user denied) redirects to the login page with oauth_failed', async () => {
    const agent = request.agent(app.getHttpServer());
    const { state } = await start(agent, 'google');
    const res = await callback(agent, 'google', { error: 'access_denied', state }).expect(302);
    expect(res.headers.location).toBe(`${appUrl}/login?error=oauth_failed`);
    expectOAuthCookieCleared(res);
  });

  it('logs the provider and the provider error code when the code is rejected', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const agent = request.agent(app.getHttpServer());
    const { state } = await start(agent, 'github');
    expectLoginRedirect(await callback(agent, 'github', { code: 'never-issued', state }));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/github.*invalid_grant/));
  });

  it('a provider API failure after the code exchange redirects with oauth_failed', async () => {
    providers.failProfileFetch = true;
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { res } = await signInWith('github', profile());
    expect(warn).toHaveBeenCalledWith('github sign-in failed: provider API is down');
    warn.mockRestore();
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${appUrl}/login?error=oauth_failed`);
    expect(await prisma.client.user.count()).toBe(0);
  });
});

describe("GET /auth/oauth/:provider/callback — takeover clears the squatter's workspace access", () => {
  function captureAccessChanges(): { events: WorkspaceAccessChangedEvent[]; stop: () => void } {
    const events: WorkspaceAccessChangedEvent[] = [];
    const listener = (event: WorkspaceAccessChangedEvent) => events.push(event);
    const emitter = app.get(EventEmitter2);
    emitter.on(WORKSPACE_ACCESS_CHANGED_EVENT, listener);
    return { events, stop: () => emitter.off(WORKSPACE_ACCESS_CHANGED_EVENT, listener) };
  }

  const byKey = (a: WorkspaceAccessChangedEvent, b: WorkspaceAccessChangedEvent) =>
    `${a.workspaceId}${a.userId}`.localeCompare(`${b.workspaceId}${b.userId}`);

  const activeOwners = (workspaceId: string) =>
    prisma.client.workspaceMember.count({
      where: { workspaceId, role: 'OWNER', user: { deletedAt: null } },
    });

  /** The squatter (unverified, victim's email) with a sole-owned workspace that has a 2nd account as ADMIN. */
  async function squatterSetup() {
    const squatter = await createUser({ emailVerifiedAt: null, passwordHash: 'attacker-hash' });
    const squatterAgent = await agentFor(squatter);
    const created = await squatterAgent.post(`${API}/workspaces`).send({ name: 'Squat' });
    expect(created.status).toBe(201);
    const squat = created.body as { id: string };
    const accomplice = await createUser();
    await addMember(squat.id, accomplice.id, 'ADMIN');
    return { squatter, squatterAgent, squat, accomplice };
  }

  it('deletes sole-owned workspaces, removes every other membership and revokes sent invites', async () => {
    const { squatter, squatterAgent, squat, accomplice } = await squatterSetup();
    // Joined someone else's workspace and invited from there.
    const otherOwner = await createUser();
    const other = await createWorkspace({ createdById: otherOwner.id });
    await addMember(other.id, otherOwner.id, 'OWNER');
    await addMember(other.id, squatter.id, 'ADMIN');
    const sent = await squatterAgent
      .post(`${API}/workspaces/${other.id}/invitations`)
      .send({ role: 'MEMBER' });
    expect(sent.status).toBe(201);
    const invite = (sent.body as { invitation: { id: string } }).invitation;
    // Co-owned with an active Owner: only the membership goes.
    const coOwner = await createUser();
    const shared = await createWorkspace({ createdById: coOwner.id });
    await addMember(shared.id, coOwner.id, 'OWNER');
    await addMember(shared.id, squatter.id, 'OWNER');
    // An invite someone else sent stays.
    const othersInvite = await (
      await agentFor(otherOwner)
    )
      .post(`${API}/workspaces/${other.id}/invitations`)
      .send({ role: 'VIEWER' });
    expect(othersInvite.status).toBe(201);

    const { events, stop } = captureAccessChanges();
    let agent: request.Agent;
    try {
      const signedIn = await signInWith('google', profile({ email: squatter.email }));
      expect(signedIn.res.headers.location).toBe(`${appUrl}/`);
      agent = signedIn.agent;
    } finally {
      stop();
    }

    expect(await prisma.client.workspace.findUnique({ where: { id: squat.id } })).toBeNull();
    expect(
      await prisma.client.workspaceMember.findMany({ where: { userId: squatter.id } }),
    ).toEqual([]);
    expect(
      await prisma.client.workspace.count({ where: { id: { in: [other.id, shared.id] } } }),
    ).toBe(2);
    expect(await activeOwners(shared.id)).toBe(1);
    expect(
      (await prisma.client.invitation.findUniqueOrThrow({ where: { id: invite.id } })).status,
    ).toBe('REVOKED');
    const kept = (othersInvite.body as { invitation: { id: string } }).invitation;
    expect(
      (await prisma.client.invitation.findUniqueOrThrow({ where: { id: kept.id } })).status,
    ).toBe('PENDING');
    expect(events.sort(byKey)).toEqual(
      [
        new WorkspaceAccessChangedEvent({ workspaceId: squat.id, userId: squatter.id }),
        new WorkspaceAccessChangedEvent({ workspaceId: squat.id, userId: accomplice.id }),
        new WorkspaceAccessChangedEvent({ workspaceId: other.id, userId: squatter.id }),
        new WorkspaceAccessChangedEvent({ workspaceId: shared.id, userId: squatter.id }),
      ].sort(byKey),
    );

    // Neither the second squatter account nor the victim (same user) keeps any access.
    const accompliceAgent = await agentFor(accomplice);
    expect((await accompliceAgent.get(`${API}/workspaces/${squat.id}`)).status).toBe(404);
    expect((await accompliceAgent.get(`${API}/workspaces`)).body).toEqual([]);
    expect((await agent!.get(`${API}/workspaces`)).body).toEqual([]);
    for (const wid of [squat.id, other.id, shared.id]) {
      expect((await agent!.get(`${API}/workspaces/${wid}`)).status).toBe(404);
    }
  });

  it("deletes the squatter's board roles in the workspaces it keeps", async () => {
    const squatter = await createUser({ emailVerifiedAt: null, passwordHash: 'attacker-hash' });
    const owner = await createUser();
    const kept = await createWorkspace({ createdById: owner.id });
    await addMember(kept.id, owner.id, 'OWNER');
    await addMember(kept.id, squatter.id, 'MEMBER');
    const board = await createBoard({ workspaceId: kept.id, createdById: owner.id });
    await addBoardMember(board.id, owner.id, 'ADMIN');
    await addBoardMember(board.id, squatter.id, 'ADMIN');
    const elsewhere = await createBoard();
    await addBoardMember(elsewhere.id, squatter.id, 'VIEWER');

    await signInWith('google', profile({ email: squatter.email }));

    expect(await prisma.client.boardMember.findMany({ where: { userId: squatter.id } })).toEqual(
      [],
    );
    expect(await prisma.client.boardMember.count({ where: { userId: owner.id } })).toBe(1);
  });

  it("leaves a verified account's workspaces alone when it links a provider", async () => {
    const owner = await createUser({ passwordHash: 'argon2-hash' });
    const ws = await createWorkspace({ createdById: owner.id });
    await addMember(ws.id, owner.id, 'OWNER');

    await signInWith('google', profile({ email: owner.email }));

    expect(await activeOwners(ws.id)).toBe(1);
  });

  it('decides from committed roles: a co-Owner demotion it waited for makes the squatter sole Owner', async () => {
    const { squatter } = await squatterSetup();
    const coOwner = await createUser();
    const ws = await createWorkspace({ createdById: coOwner.id });
    await addMember(ws.id, coOwner.id, 'OWNER');
    await addMember(ws.id, squatter.id, 'OWNER');

    let pending: Promise<{ res: Response }> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // The co-Owner steps down; the takeover starts before that commits.
        await tx.workspaceMember.update({
          where: { workspaceId_userId: { workspaceId: ws.id, userId: coOwner.id } },
          data: { role: 'ADMIN' },
        });
        pending = signInWith('github', profile({ email: squatter.email }));
        await waitForLockWaiter();
      },
      { timeout: 15_000 },
    );
    expect((await pending!).res.headers.location).toBe(`${appUrl}/`);

    // Never a workspace without an Owner: the squatter was its only Owner, so it is gone.
    expect(await prisma.client.workspace.findUnique({ where: { id: ws.id } })).toBeNull();
  });

  it('keeps an Owner when a co-Owner steps down at the same time as the takeover', async () => {
    const { squatter } = await squatterSetup();
    const coOwner = await createUser();
    const ws = await createWorkspace({ createdById: coOwner.id });
    await addMember(ws.id, coOwner.id, 'OWNER');
    await addMember(ws.id, squatter.id, 'OWNER');
    const coOwnerAgent = await agentFor(coOwner);

    let takeover: Promise<{ res: Response }> | undefined;
    let demotion: Promise<Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "WorkspaceMember" WHERE "workspaceId" = ${ws.id}::uuid FOR UPDATE`;
        takeover = signInWith('github', profile({ email: squatter.email }));
        await waitForLockWaiter(1);
        demotion = coOwnerAgent
          .patch(`${API}/workspaces/${ws.id}/members/${coOwner.id}`)
          .send({ role: 'ADMIN' })
          .then((r) => r);
        await waitForLockWaiter(2);
      },
      { timeout: 15_000 },
    );
    expect((await takeover!).res.headers.location).toBe(`${appUrl}/`);
    const { status } = await demotion!;

    const exists = await prisma.client.workspace.findUnique({ where: { id: ws.id } });
    if (exists) {
      // The takeover went first: the co-Owner is the last Owner and cannot step down.
      expect(status).toBe(409);
      expect(await activeOwners(ws.id)).toBe(1);
    } else {
      // The demotion went first: the squatter was left as sole Owner, so the workspace went.
      expect(status).toBe(200);
    }
    expect(await prisma.client.workspaceMember.count({ where: { userId: squatter.id } })).toBe(0);
  });

  it('does not deadlock with the squatter deleting their own workspace at the same time', async () => {
    const { squatter, squatterAgent, squat } = await squatterSetup();

    let takeover: Promise<{ res: Response }> | undefined;
    let deletion: Promise<Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "WorkspaceMember" WHERE "workspaceId" = ${squat.id}::uuid FOR UPDATE`;
        takeover = signInWith('google', profile({ email: squatter.email }));
        await waitForLockWaiter(1, '%Workspace%');
        deletion = squatterAgent
          .delete(`${API}/workspaces/${squat.id}`)
          .send({ confirm: 'Squat' })
          .then((r) => r);
        await waitForLockWaiter(2, '%Workspace%');
      },
      { timeout: 15_000 },
    );
    expect((await takeover!).res.headers.location).toBe(`${appUrl}/`);
    expect([204, 404]).toContain((await deletion!).status);
    expect(await prisma.client.workspace.findUnique({ where: { id: squat.id } })).toBeNull();
  });

  it('does not deadlock with deleting a workspace where the squatter is a member with pending invites', async () => {
    const { squatter, squatterAgent } = await squatterSetup();
    const otherOwner = await createUser();
    const other = await createWorkspace({ createdById: otherOwner.id, name: 'Other' });
    await addMember(other.id, otherOwner.id, 'OWNER');
    await addMember(other.id, squatter.id, 'ADMIN');
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const sent = await squatterAgent
        .post(`${API}/workspaces/${other.id}/invitations`)
        .send({ role: 'MEMBER' })
        .expect(201);
      ids.push((sent.body as { invitation: { id: string } }).invitation.id);
    }
    const [low, high] = ids.sort();
    // Rewriting the lower-id invite puts its live tuple after the other one, so a plain scan (the
    // revoke's UPDATE) meets `high` first while an `ORDER BY "id"` lock takes `low` first.
    await rewriteInvitation(low!);
    expect(await invitationScanOrder(other.id)).toEqual([high, low]);
    const ownerAgent = await agentFor(otherOwner);

    let takeover: Promise<{ res: Response }> | undefined;
    let deletion: Promise<Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // Holding `high` parks the takeover on revoking the invites (it already holds the user
        // row)...
        await tx.$queryRaw`SELECT 1 FROM "Invitation" WHERE "id" = ${high}::uuid FOR UPDATE`;
        takeover = signInWith('google', profile({ email: squatter.email }));
        await waitForLockWaiter(1, '%Invitation%');
        // ...and the deletion queues behind it on the invites: it must hold neither an invite
        // the takeover still needs nor the member rows the takeover goes on to lock.
        deletion = ownerAgent
          .delete(`${API}/workspaces/${other.id}`)
          .send({ confirm: 'Other' })
          .then((r) => r);
        await waitForLockWaiter(2, '%');
      },
      { timeout: 15_000 },
    );

    expect((await takeover!).res.headers.location).toBe(`${appUrl}/`);
    expect((await deletion!).status).toBe(204);
    expect(await prisma.client.workspace.findUnique({ where: { id: other.id } })).toBeNull();
    expect(await prisma.client.invitation.count({ where: { workspaceId: other.id } })).toBe(0);
  });

  /**
   * Runs the victim's OAuth login and, while the takeover holds all of its locks (it is parked on
   * deleting the squatter's sessions, its last step), sends `squatterRequest` with the squatter's
   * still-valid session; returns both once the takeover has committed.
   */
  async function duringTakeover(
    squatter: { id: string; email: string },
    squatterRequest: () => Promise<Response>,
    /** The lock wait the in-flight request ends up in. */
    waitPattern = '%FOR SHARE%',
  ): Promise<{ takeover: Response; inFlight: Response }> {
    let takeover: Promise<{ res: Response }> | undefined;
    let inFlight: Promise<Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Session" WHERE "userId" = ${squatter.id}::uuid FOR UPDATE`;
        takeover = signInWith('google', profile({ email: squatter.email }));
        await waitForLockWaiter(1, '%DELETE FROM "Session"%');
        inFlight = squatterRequest();
        await waitForLockWaiter(1, waitPattern);
      },
      { timeout: 15_000 },
    );
    const [{ res }, inFlightRes] = await Promise.all([takeover!, inFlight!]);
    return { takeover: res, inFlight: inFlightRes };
  }

  it('an invite the squatter sends during the takeover does not survive it', async () => {
    const { squatter, squatterAgent } = await squatterSetup();
    const otherOwner = await createUser();
    const other = await createWorkspace({ createdById: otherOwner.id });
    await addMember(other.id, otherOwner.id, 'OWNER');
    await addMember(other.id, squatter.id, 'ADMIN');

    const { takeover, inFlight } = await duringTakeover(squatter, () =>
      squatterAgent
        .post(`${API}/workspaces/${other.id}/invitations`)
        .send({ role: 'MEMBER' })
        .then((r) => r),
    );

    expect(takeover.headers.location).toBe(`${appUrl}/`);
    expect([401, 404]).toContain(inFlight.status);
    expect(
      await prisma.client.invitation.count({
        where: { invitedById: squatter.id, status: 'PENDING' },
      }),
    ).toBe(0);
  });

  it('an invite the squatter accepts during the takeover adds no membership', async () => {
    const { squatter, squatterAgent } = await squatterSetup();
    const accomplice = await createUser();
    const lair = await createWorkspace({ createdById: accomplice.id });
    await addMember(lair.id, accomplice.id, 'OWNER');
    const sent = await (
      await agentFor(accomplice)
    )
      .post(`${API}/workspaces/${lair.id}/invitations`)
      .send({ role: 'MEMBER' })
      .expect(201);
    const token = new URL((sent.body as { url: string }).url).pathname.split('/').pop()!;

    const { takeover, inFlight } = await duringTakeover(squatter, () =>
      squatterAgent.post(`${API}/invitations/${token}/accept`).then((r) => r),
    );

    expect(takeover.headers.location).toBe(`${appUrl}/`);
    expect(inFlight.status).toBe(401);
    expect(await prisma.client.workspaceMember.count({ where: { userId: squatter.id } })).toBe(0);
  });

  it("someone accepting the squatter's invite during the takeover does not deadlock with it", async () => {
    const { squatter, squatterAgent } = await squatterSetup();
    const otherOwner = await createUser();
    const other = await createWorkspace({ createdById: otherOwner.id });
    await addMember(other.id, otherOwner.id, 'OWNER');
    await addMember(other.id, squatter.id, 'ADMIN');
    const sent = await squatterAgent
      .post(`${API}/workspaces/${other.id}/invitations`)
      .send({ role: 'MEMBER' })
      .expect(201);
    const token = new URL((sent.body as { url: string }).url).pathname.split('/').pop()!;
    const joiner = await createUser();
    const joinerAgent = await agentFor(joiner);

    let takeover: Promise<{ res: Response }> | undefined;
    let accepted: Promise<Response> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        // Parks the takeover on the squatter's member row (its member lock statement)...
        await tx.$queryRaw`
          SELECT 1 FROM "WorkspaceMember"
          WHERE "workspaceId" = ${other.id}::uuid AND "userId" = ${squatter.id}::uuid FOR UPDATE`;
        takeover = signInWith('google', profile({ email: squatter.email }));
        await waitForLockWaiter(1, '%WorkspaceMember%FOR UPDATE%');
        // ...while an accept of the squatter's invite starts: it must not hold the invite row
        // while waiting for a member row the takeover holds, nor the reverse.
        accepted = joinerAgent.post(`${API}/invitations/${token}/accept`).then((r) => r);
        await waitForLockWaiter(2, '%');
      },
      { timeout: 15_000 },
    );

    expect((await takeover!).res.headers.location).toBe(`${appUrl}/`);
    // The takeover revoked the invite before the accept could lock it.
    expect((await accepted!).status).toBe(404);
    expect(await prisma.client.workspaceMember.count({ where: { userId: joiner.id } })).toBe(0);
  });

  it('a workspace the squatter creates during the takeover is not created', async () => {
    const { squatter, squatterAgent } = await squatterSetup();

    const { takeover, inFlight } = await duringTakeover(squatter, () =>
      squatterAgent
        .post(`${API}/workspaces`)
        .send({ name: 'Late' })
        .then((r) => r),
    );

    expect(takeover.headers.location).toBe(`${appUrl}/`);
    expect(inFlight.status).toBe(401);
    expect(await prisma.client.workspaceMember.count({ where: { userId: squatter.id } })).toBe(0);
    expect(await prisma.client.workspace.count({ where: { name: 'Late' } })).toBe(0);
  });

  it("a squatter DELETE /me in flight during the takeover does not delete the victim's account", async () => {
    const { squatter, squatterAgent } = await squatterSetup();

    const { takeover, inFlight } = await duringTakeover(
      squatter,
      () => squatterAgent.delete(`${API}/me`).then((r) => r),
      '%FROM "User"%FOR UPDATE%',
    );

    expect(takeover.headers.location).toBe(`${appUrl}/`);
    expect(inFlight.status).toBe(401);
    const user = await prisma.client.user.findUniqueOrThrow({ where: { id: squatter.id } });
    expect(user.deletedAt).toBeNull();
    expect(user.email).toBe(squatter.email);
    expect(await prisma.client.oAuthAccount.count({ where: { userId: squatter.id } })).toBe(1);
  });

  it('a squatter DELETE /me committing mid-takeover makes the login start a fresh account', async () => {
    const { squatter, squatterAgent } = await squatterSetup();
    // Co-owned, so the squatter may delete their account; its row parks the takeover.
    const coOwner = await createUser();
    const ws = await createWorkspace({ createdById: coOwner.id });
    await addMember(ws.id, coOwner.id, 'OWNER');
    await addMember(ws.id, squatter.id, 'OWNER');
    // The sole-owned "Squat" would block DELETE /me (409): hand it to the co-Owner.
    await prisma.client.workspaceMember.updateMany({
      where: { userId: squatter.id, workspace: { name: 'Squat' } },
      data: { role: 'ADMIN' },
    });
    const squatWs = await prisma.client.workspace.findFirstOrThrow({ where: { name: 'Squat' } });
    await addMember(squatWs.id, coOwner.id, 'OWNER');
    const email = squatter.email;
    const p = profile({ email });

    let takeover: ReturnType<typeof signInWith> | undefined;
    await prisma.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Workspace" WHERE "id" = ${ws.id}::uuid FOR UPDATE`;
        takeover = signInWith('github', p);
        await waitForLockWaiter(1, '%FROM "Workspace"%');
        await squatterAgent.delete(`${API}/me`).expect(204);
      },
      { timeout: 15_000 },
    );
    const { res, agent } = await takeover!;

    expect(res.headers.location).toBe(`${appUrl}/`);
    const fresh = await prisma.client.user.findUniqueOrThrow({ where: { email } });
    expect(fresh.id).not.toBe(squatter.id);
    expect(fresh.emailVerifiedAt).toBeInstanceOf(Date);
    const link = await prisma.client.oAuthAccount.findFirstOrThrow({
      where: { providerUserId: p.providerUserId },
    });
    expect(link.userId).toBe(fresh.id);
    expect(await prisma.client.oAuthAccount.count({ where: { userId: squatter.id } })).toBe(0);
    expect((await whoAmI(agent).expect(200)).body).toEqual({ id: fresh.id });
  });
});
