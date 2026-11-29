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
 *
 * Global order. Every transaction takes the rows it needs in this order (skipping what it does
 * not need), so no two of them wait for each other in a cycle:
 *
 *   Workspace → Invitation → User → WorkspaceMember → Board → Column / Card rows
 *
 * Board mutations (`BoardTxService` in `modules/boards/board-tx.service.ts`) take, in order:
 * 1. the clientMutationId claim (a ProcessedMutation insert, which only a duplicate of the same id
 *    waits on; its FK takes the actor's User `FOR KEY SHARE`);
 * 2. the actor's User row, plus any other users the mutation names (`options.users`), all
 *    `FOR KEY SHARE` in one statement ordered by id, for every mutation with an actor (cmid or
 *    not). Later FK inserts (activity actorId, createdById, ...) then never wait for a User row;
 *    only a User `FOR UPDATE` (`DELETE /me`) blocks `FOR KEY SHARE`, and `DELETE /me` then goes
 *    on to member rows (and BoardMember rows), so waiting for the User only after a member,
 *    BoardMember or Board row would close a cycle;
 * 3. `beforeBoardLock` (member rows), then the Board row `FOR UPDATE`, before `fn` touches any
 *    Column, Card or other board-owned row, so the mutations of one board run one at a time.
 * Board creation has no Board row to lock: after step 2 it takes the Workspace `FOR KEY SHARE`,
 * so User comes before Workspace there. That inversion is harmless: `FOR KEY SHARE` on a User
 * conflicts only with `DELETE /me`'s `FOR UPDATE`, and `DELETE /me` never locks a Workspace row;
 * the OAuth takeover's `FOR NO KEY UPDATE` does not conflict with it.
 * A workspace or board delete reaches the board-owned rows only through the cascade, after the
 * Board row. So a transaction holding a User row `FOR UPDATE` must never wait for a Board row
 * lock (BoardMember cleanup on account deletion: delete the rows without locking their Board).
 *
 * Board mutations that depend on a workspace membership:
 * - Board creation (`BoardsService.create`): creator's User `FOR KEY SHARE` (step 2) → workspace
 *   `FOR KEY SHARE` → creator's member row `FOR SHARE` → the Board insert.
 * - Board role assignment (`BoardMembersService.setRole`): actor's and target's Users
 *   `FOR KEY SHARE` (step 2, one statement) → target's member row `FOR SHARE`
 *   (`beforeBoardLock`) → Board `FOR UPDATE` → the BoardMember upsert.
 * So no board mutation waits for a member row while holding a Board row (workspace deletion and
 * the OAuth takeover hold member rows while their cascade deletes Boards).
 * - BoardMember cleanup (`deleteBoardMemberships`: member removal and leave, `DELETE /me`, OAuth
 *   takeover): after the member rows, the user's BoardMember rows `FOR UPDATE` ordered by board
 *   id, never their Board. A board mutation holding a Board may lock one of those rows (a role
 *   removal, a board delete's cascade), but it already holds its User rows (step 2), so it waits
 *   for no User or member row afterwards.
 *
 * Within a table, a statement that locks several rows takes them in key order, in a single
 * statement `ORDER BY` the key and `FOR UPDATE`/`FOR SHARE`: workspaces and invitations by
 * `"id"`, member rows by `("workspaceId", "userId")`. A plain multi-row UPDATE or DELETE locks in
 * scan order, which follows the physical layout and can differ between two transactions, so it
 * is only issued after the rows are locked in key order (or as the outer statement of such a
 * lock, see `expireInvitations`).
 *
 * - Joins (`InvitationsService.accept`): workspace `FOR KEY SHARE` → invite `FOR UPDATE` → the
 *   accepting user `FOR SHARE` (`lockUserForMembership`) → the inviter's member row `FOR SHARE`
 *   (an invite is only valid while its inviter may still issue it) → the membership insert.
 *   Workspace creation: user → insert. Invite creation: workspace → inviter user → inviter's
 *   member row, all shared; it may then revoke the single pending invite for the same address
 *   (serialized per address) and so wait for an accept of it, which never waits for the creation
 *   (its locks on those rows are shared too).
 * - `DELETE /me`: user `FOR UPDATE` → member rows (`lockSoleOwnedWorkspaces`). Member role
 *   changes, removals and leaves: member rows only (`withActive` reads users without locking).
 *   Neither ever waits on an Invitation (or a User) row while holding member rows, so an accept
 *   holding an invite and waiting for an inviter's member row always gets it once they commit.
 * - Workspace deletion: workspace `FOR UPDATE` → its invitations `FOR UPDATE` (by id) → its
 *   member rows (by user id) → the cascade. It never locks a User row.
 * - Invitation expiry (`expireInvitations`): the expired PENDING invitations `FOR UPDATE` (by
 *   id), then the update. It locks nothing else.
 * - OAuth takeover (`removeAllWorkspaceAccess`): owned workspaces `FOR UPDATE` (by id) → user
 *   `FOR NO KEY UPDATE` → its PENDING invitations `FOR UPDATE` (by id), then revoked → member
 *   rows. The invitations come after the user row (not before, as the global order would have
 *   it) so that no invite created meanwhile survives. This User → Invitation inversion is the
 *   only departure from the global order, so a cycle needs a transaction that holds one of the
 *   invitations the takeover revokes (one the squatter sent) and then waits for the squatter's
 *   user row. Workspace deletion and expiry never lock a User row (and take invitations in the
 *   same id order as the takeover); invite creation and `DELETE /me` take the user row before
 *   any invitation; an accept locks only the accepting user's row (and the inviter's row only
 *   `FOR KEY SHARE` through foreign keys, which the takeover's `FOR NO KEY UPDATE` does not block).
 *   So the only remaining cycle is the squatter accepting an invite it sent itself during the
 *   takeover: the accept holds that invite and waits for the squatter's user row while the
 *   takeover holds the user row and waits for the invite; Postgres aborts one of the two
 *   (deadlock, a 500 for the accept or a failed OAuth login that can simply be retried).
 *   Accepted: only the attacker can trigger it, against itself.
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
 * waits and then sees (and locks) the new membership. Take it before any member row (see the
 * global order above). Returns the user's (committed) email and verification time. Invite
 * creation uses it too, for the inviter (see `InvitationsService.create`).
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
