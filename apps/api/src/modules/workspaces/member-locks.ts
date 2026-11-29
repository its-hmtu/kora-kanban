import { ErrorCode, type WorkspaceRole } from '@kora/shared';
import { DomainError } from '../../common/errors/domain-error';
import type { Prisma } from '../../generated/prisma/client';

/**
 * Member lock protocol, shared by everything that removes or downgrades an Owner (account
 * deletion, member role change / removal / leave, workspace deletion, OAuth takeover via
 * `removeAllWorkspaceAccess`): lock the affected `WorkspaceMember` rows `FOR UPDATE` in one
 * statement ordered by `("workspaceId", "userId")` and decide only from the rows that statement
 * returned. Postgres re-checks a row that changed while
 * the statement waited for it, so the returned roles are the committed ones; an Owner row the
 * statement did not lock is ignored, which can only make the "≥ 1 Owner" check stricter.
 */
export interface LockedMemberRow {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export interface LockedMember extends LockedMemberRow {
  /** The member's account is not deleted (read after the locks were taken). */
  active: boolean;
}

/**
 * Adds `active` to rows a lock statement returned. Read in a new statement, after the locks are
 * held: the lock statement's own snapshot may predate an account deletion it waited for.
 */
export async function withActive(
  tx: Prisma.TransactionClient,
  rows: LockedMemberRow[],
): Promise<LockedMember[]> {
  const deleted = await tx.user.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.userId))] }, deletedAt: { not: null } },
    select: { id: true },
  });
  const deletedIds = new Set(deleted.map((u) => u.id));
  return rows.map((r) => ({ ...r, active: !deletedIds.has(r.userId) }));
}

/** Whether `locked` holds an active OWNER of `workspaceId` other than `userId`. */
export const hasOtherActiveOwner = (
  locked: readonly LockedMember[],
  workspaceId: string,
  userId: string,
) =>
  locked.some(
    (m) => m.workspaceId === workspaceId && m.userId !== userId && m.role === 'OWNER' && m.active,
  );

/**
 * Refuses (401) when the request's session no longer exists. Sessions are served from a cache, so
 * a request authenticated just before its sessions were revoked (OAuth takeover, sign-out
 * everywhere) can still be running; call this after taking the locks that make it wait for the
 * revoking transaction, in a new statement, so it sees that commit.
 */
export async function assertSessionActive(
  tx: Prisma.TransactionClient,
  sessionId: string,
): Promise<void> {
  const [session] = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM "Session" WHERE "id" = ${sessionId}::uuid`;
  if (!session) throw new DomainError(ErrorCode.UNAUTHENTICATED, 401);
}

/**
 * For every path that INSERTS a membership for `userId` (workspace creation, invitation accept):
 * holds the user row `FOR SHARE` until the caller's transaction ends and refuses (401) when the
 * account is deleted or the request's session (`sessionId`) was revoked meanwhile. `DELETE /me`
 * (`FOR UPDATE`) and the OAuth takeover (`FOR NO KEY UPDATE`, which also deletes the sessions)
 * lock that row first, so either the insert waits and then sees the change, or the other side
 * waits and then sees (and locks) the new membership. Returns the user's (committed) email and
 * verification time. Invite creation uses it too, for the inviter (see `InvitationsService.create`).
 */
export async function lockUserForMembership(
  tx: Prisma.TransactionClient,
  userId: string,
  sessionId: string,
): Promise<{ email: string; emailVerifiedAt: Date | null }> {
  const [user] = await tx.$queryRaw<
    { email: string; emailVerifiedAt: Date | null; deletedAt: Date | null }[]
  >`
    SELECT "email"::text AS "email", "emailVerifiedAt", "deletedAt" FROM "User"
    WHERE "id" = ${userId}::uuid
    FOR SHARE`;
  if (!user || user.deletedAt) throw new DomainError(ErrorCode.UNAUTHENTICATED, 401);
  await assertSessionActive(tx, sessionId);
  return { email: user.email, emailVerifiedAt: user.emailVerifiedAt };
}
