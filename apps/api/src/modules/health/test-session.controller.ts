import { Controller, HttpCode, Inject, NotFoundException, Post, Req, Res } from '@nestjs/common';
import { registerSchema, type RegisterInput } from '@kora/shared';
import type { Request, Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { ZodBody } from '../../common/pipes/zod-validation.pipe';
import { APP_CONFIG } from '../../infra/config/config.module';
import type { Env } from '../../infra/config/env';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { AUTH_USER_SELECT, type AuthUser } from '../auth/auth.types';

/** `{email, name}`, validated by the same rules as registration. */
type TestSessionInput = Pick<RegisterInput, 'email' | 'name'>;

/**
 * Test-only: `POST /api/v1/__test/session {email, name}` signs a verified user in for Playwright
 * setup (e2e/fixtures.ts `signUpAndLogin`), without spending the real auth rate limits. It reuses
 * the user with that email, or creates one (verified, no password), then signs in through
 * `AuthService.signIn` (sets `kora_sid` + a fresh `kora_csrf`). Only mounted when NODE_ENV=test
 * (`TestResetModule` in AppModule); the handler checks again so a wiring mistake can never expose
 * it. Public, but CSRF-protected like any other POST.
 */
@Controller('__test')
export class TestSessionController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: Env,
  ) {}

  @Public()
  @Post('session')
  @HttpCode(200)
  async session(
    @ZodBody(registerSchema.pick({ email: true, name: true })) { email, name }: TestSessionInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ user: AuthUser }> {
    if (this.config.NODE_ENV !== 'test') throw new NotFoundException();
    const user = await this.prisma.client.user.upsert({
      where: { email },
      create: { email, name, emailVerifiedAt: new Date() },
      update: {},
      select: AUTH_USER_SELECT,
    });
    await this.auth.signIn(user.id, req, res);
    return { user };
  }
}
