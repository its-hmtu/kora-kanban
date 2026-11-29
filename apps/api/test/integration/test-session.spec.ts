import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv, type Env } from '../../src/infra/config/env';
import type { AuthService } from '../../src/modules/auth/auth.service';
import { TestSessionController } from '../../src/modules/health/test-session.controller';
import { createUser } from '../setup/factories';
import { closeHarness, createTestApp, getPrisma, resetDb } from '../setup/test-app';

const API = '/api/v1';
const SESSION = `${API}/__test/session`;
const ORIGIN = 'http://localhost:5173';

/** An anonymous agent holding a CSRF token, like the SPA before sign-in. */
async function anonAgent(app: NestExpressApplication): Promise<request.Agent> {
  const agent = request.agent(app.getHttpServer());
  const res = await agent.get(`${API}/auth/csrf`).expect(200);
  return agent.set('Origin', ORIGIN).set('X-CSRF-Token', res.body.csrfToken as string);
}

const cookieNames = (res: request.Response): string[] =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []).map((c) => c.split('=')[0]!);

afterAll(closeHarness);

describe('POST /api/v1/__test/session (NODE_ENV=test)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });
  beforeEach(resetDb);

  it('creates a verified user and signs them in (kora_sid + fresh kora_csrf)', async () => {
    const agent = await anonAgent(app);
    const res = await agent
      .post(SESSION)
      .send({ email: 'e2e-user@example.com', name: 'E2E User' })
      .expect(200);

    expect(res.body.user).toMatchObject({ email: 'e2e-user@example.com', name: 'E2E User' });
    expect(res.body.user.emailVerifiedAt).toEqual(expect.any(String));
    expect(cookieNames(res)).toEqual(expect.arrayContaining(['kora_sid', 'kora_csrf']));

    const user = await (
      await getPrisma()
    ).client.user.findUniqueOrThrow({
      where: { email: 'e2e-user@example.com' },
    });
    expect(user.emailVerifiedAt).not.toBeNull();
    const me = await agent.get(`${API}/me`).expect(200);
    expect(me.body.user.id).toBe(user.id);
  });

  it('reuses an existing user instead of creating another', async () => {
    const existing = await createUser({ email: 'again@example.com', name: 'Already Here' });
    const res = await (
      await anonAgent(app)
    )
      .post(SESSION)
      .send({ email: 'again@example.com', name: 'Ignored' })
      .expect(200);

    expect(res.body.user.id).toBe(existing.id);
    expect(await (await getPrisma()).client.user.count()).toBe(1);
  });

  it('validates the body (422) and is CSRF-protected (403)', async () => {
    await (await anonAgent(app)).post(SESSION).send({ email: 'nope', name: 'X' }).expect(422);
    await request(app.getHttpServer())
      .post(SESSION)
      .set('Origin', ORIGIN)
      .send({ email: 'csrf@example.com', name: 'X' })
      .expect(403);
    expect(await (await getPrisma()).client.user.count()).toBe(0);
  });
});

describe.each(['development', 'production'] as const)(
  'POST /api/v1/__test/session (NODE_ENV=%s)',
  (nodeEnv) => {
    let app: NestExpressApplication;

    beforeAll(async () => {
      await getPrisma(); // harness env: real database and Redis for this worker
      // AppModule decides at definition time; re-evaluate it under the target NODE_ENV.
      vi.resetModules();
      process.env.NODE_ENV = nodeEnv;
      const { AppModule } = await import('../../src/app.module.js');
      process.env.NODE_ENV = 'test';
      const { configureApp } = await import('../../src/app.setup.js');
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
      app = moduleRef.createNestApplication<NestExpressApplication>();
      configureApp(app, loadEnv());
      await app.init();
    });
    afterAll(async () => {
      process.env.NODE_ENV = 'test';
      await app.close();
    });

    it('does not exist (404) and creates nothing', async () => {
      await resetDb();
      await (
        await anonAgent(app)
      )
        .post(SESSION)
        .send({ email: 'ghost@example.com', name: 'Ghost' })
        .expect(404);
      expect(await (await getPrisma()).client.user.count()).toBe(0);
    });
  },
);

describe('TestSessionController handler guard', () => {
  it.each(['development', 'production'] as const)(
    'refuses with 404 if ever mounted under NODE_ENV=%s',
    async (nodeEnv) => {
      const prisma = await getPrisma();
      await resetDb();
      const config = { ...loadEnv(), NODE_ENV: nodeEnv } satisfies Env;
      const auth = { signIn: vi.fn() } as unknown as AuthService;
      const controller = new TestSessionController(prisma, auth, config);
      await expect(
        controller.session({ email: 'ghost@example.com', name: 'Ghost' }, {} as never, {} as never),
      ).rejects.toMatchObject({ status: 404 });
      expect(await prisma.client.user.count()).toBe(0);
    },
  );
});
