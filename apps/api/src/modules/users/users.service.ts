import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ErrorCode,
  type ChangePasswordInput,
  type Locale,
  type UpdateMeInput,
  type WorkspaceSummary,
} from '@kora/shared';
import type { Request, Response } from 'express';
import { DomainError } from '../../common/errors/domain-error';
import type { Locale as DbLocale, OAuthProvider, Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { deleteBoardMemberships } from '../boards/board-member-cleanup';
import { AUTH_USER_SELECT } from '../auth/auth.types';
import { PasswordService } from '../auth/password.service';
import { CLOCK, SessionService, type Clock } from '../auth/session.service';
import {
  WORKSPACE_ACCESS_CHANGED_EVENT,
  WorkspaceAccessChangedEvent,
} from '../workspaces/workspace-access-changed.event';
import { assertSessionActive } from '../workspaces/member-locks';
import { WorkspacesService } from '../workspaces/workspaces.service';

const ME_SELECT = {
  ...AUTH_USER_SELECT,
  avatarUrl: true,
  passwordHash: true,
} satisfies Prisma.UserSelect;

/** `GET /me` body; `workspaces` are the user's memberships sorted by name. */
export interface MeResponse {
  user: {
    id: string;
    email: string;
    name: string;
    avatarUrl: string | null;
    locale: Locale;
    theme: 'light' | 'dark' | 'system';
    timezone: string;
    emailVerifiedAt: Date | null;
    hasPassword: boolean;
  };
  providers: OAuthProvider[];
  workspaces: WorkspaceSummary[];
}

const currentPasswordError = (code: 'PASSWORD_INCORRECT' | 'PASSWORD_NOT_SET') =>
  new DomainError(ErrorCode.VALIDATION, 422, { fieldErrors: { currentPassword: [code] } });

// The DB enum is identifier-safe (`zh_CN`); the API speaks the app-level ids (`zh-CN`).
const toDbLocale = (locale: Locale) => locale.replace('-', '_') as DbLocale;
const fromDbLocale = (locale: DbLocale) => locale.replace('_', '-') as Locale;

/** The signed-in user's own account (`/me`, US1). */
@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly workspaces: WorkspacesService,
    private readonly events: EventEmitter2,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async getMe(userId: string): Promise<MeResponse> {
    const [user, accounts, workspaces] = await Promise.all([
      this.prisma.client.user.findFirstOrThrow({
        where: { id: userId, deletedAt: null },
        select: ME_SELECT,
      }),
      this.prisma.client.oAuthAccount.findMany({
        where: { userId },
        select: { provider: true },
      }),
      this.workspaces.listForUser(userId),
    ]);
    const { passwordHash, locale, ...profile } = user;
    return {
      user: { ...profile, locale: fromDbLocale(locale), hasPassword: passwordHash !== null },
      providers: [...new Set(accounts.map((a) => a.provider))].sort(),
      workspaces,
    };
  }

  /**
   * Sessions cache only the session row; the session guard re-reads the user on every request,
   * so the change is visible to the next request without touching the session cache.
   */
  async updateMe(userId: string, input: UpdateMeInput): Promise<MeResponse> {
    const { locale, ...rest } = input;
    await this.prisma.client.user.update({
      where: { id: userId, deletedAt: null },
      data: { ...rest, ...(locale && { locale: toDbLocale(locale) }) },
    });
    return this.getMe(userId);
  }

  /**
   * Verifies the current password, stores the new one (only if the hash is still the verified
   * one), signs out every session and gives this browser a new session and CSRF token.
   */
  async changePassword(
    userId: string,
    { currentPassword, newPassword }: ChangePasswordInput,
    req: Request,
    res: Response,
  ): Promise<void> {
    const { passwordHash } = await this.prisma.client.user.findFirstOrThrow({
      where: { id: userId, deletedAt: null },
      select: { passwordHash: true },
    });
    if (!passwordHash) throw currentPasswordError('PASSWORD_NOT_SET');
    if (!(await this.passwords.verify(passwordHash, currentPassword))) {
      throw currentPasswordError('PASSWORD_INCORRECT');
    }
    await this.passwords.assertNotBreached(newPassword, 'newPassword');
    const updated = await this.prisma.client.user.updateMany({
      where: { id: userId, deletedAt: null, passwordHash },
      data: { passwordHash: await this.passwords.hash(newPassword) },
    });
    // Changed concurrently (reset, OAuth takeover, another change): the verified password is stale.
    if (updated.count !== 1) throw currentPasswordError('PASSWORD_INCORRECT');
    await this.sessions.revokeAllForUser(userId);
    await this.auth.signIn(userId, req, res);
  }

  /**
   * Soft delete that frees the email: in one transaction marks the user deleted, scrubs the email
   * to an unroutable placeholder, drops the password, verification state, linked OAuth accounts,
   * unused tokens, every workspace membership and every board role, so the address (or provider
   * account) can sign up again as a new user. Then emits a `WorkspaceAccessChangedEvent` for each workspace the user
   * left, and revokes every session and clears the cookies.
   *
   * Blocked with 409 LAST_OWNER (details `{ workspaces: [{id, name}] }`) while the user is the only
   * active Owner of a workspace. The check holds the member lock protocol's row locks (see
   * `WorkspacesService.lockSoleOwnedWorkspaces`) in the same transaction as the scrub, so a
   * concurrent Owner removal or downgrade (or a co-Owner deleting their account) cannot leave a
   * workspace without an Owner.
   *
   * A session revoked while this waited for the user row (OAuth takeover of the account, which
   * holds that row) → 401: the account now belongs to someone else.
   */
  async deleteMe(userId: string, sessionId: string, res: Response): Promise<void> {
    const left = await this.prisma.client.$transaction(async (tx) => {
      // The user row first: every path that inserts a membership holds it FOR SHARE, so one
      // committed meanwhile is visible to the member locks below (see `lockUserForMembership`).
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      await assertSessionActive(tx, sessionId);
      const soleOwned = await this.workspaces.lockSoleOwnedWorkspaces(tx, userId);
      if (soleOwned.length) {
        throw new DomainError(ErrorCode.LAST_OWNER, 409, { workspaces: soleOwned });
      }
      await tx.user.update({
        where: { id: userId, deletedAt: null },
        data: {
          deletedAt: this.clock.now(),
          email: `deleted+${userId}@deleted.invalid`,
          passwordHash: null,
          emailVerifiedAt: null,
        },
      });
      await tx.oAuthAccount.deleteMany({ where: { userId } });
      await tx.verificationToken.deleteMany({ where: { userId, usedAt: null } });
      await deleteBoardMemberships(tx, userId);
      return tx.$queryRaw<{ workspaceId: string }[]>`
        DELETE FROM "WorkspaceMember" WHERE "userId" = ${userId}::uuid RETURNING "workspaceId"`;
    });
    // Before signing out: the memberships are gone whether or not that succeeds.
    for (const { workspaceId } of left) {
      this.events.emit(
        WORKSPACE_ACCESS_CHANGED_EVENT,
        new WorkspaceAccessChangedEvent({ workspaceId, userId }),
      );
    }
    await this.auth.logoutAll(userId, res);
  }
}
