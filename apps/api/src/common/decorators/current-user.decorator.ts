import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { AuthUser, SessionInfo } from '../../modules/auth/auth.types';

/** The authenticated user set by `SessionAuthGuard` (undefined only on anonymous `@Public()` hits). */
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser | undefined =>
    ctx.switchToHttp().getRequest<Request>().user,
);

/** The authenticated session set by `SessionAuthGuard` (undefined only on anonymous `@Public()` hits). */
export const CurrentSession = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): SessionInfo | undefined =>
    ctx.switchToHttp().getRequest<Request>().session,
);
