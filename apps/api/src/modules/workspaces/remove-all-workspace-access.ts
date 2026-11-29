import type { Prisma } from '../../generated/prisma/client';
import { deleteBoardMemberships } from '../boards/board-member-cleanup';
import { hasOtherActiveOwner, withActive, type LockedMemberRow } from './member-locks';
import { WorkspaceAccessChangedEvent } from './workspace-access-changed.event';

/**
 * Inside the caller's transaction, strips `userId` of all workspace access (OAuth takeover of an
 * unverified account, whose workspaces may be an attacker's): deletes the workspaces where it is
 * the only active Owner (everything below cascades), removes its membership (and board roles)
 * everywhere else and revokes every PENDING invitation it sent. Returns the access changes to emit
 * after commit, one per (workspace, former member).
 *
 * Locks, in order (the member lock protocol, see `member-locks.ts`):
 * 1. the rows of the workspaces it owns, `FOR UPDATE`, ordered by id: workspace deletion takes
 *    that row before its member rows, and joins take it (`FOR KEY SHARE`) before the user row;
 * 2. the user row `FOR NO KEY UPDATE`, so a membership insert (`lockUserForMembership`, `FOR SHARE`)
 *    or an invite creation either commits first and is seen below, or waits for this transaction;
 * 3. the PENDING invitations it sent, `FOR UPDATE` in id order (like every multi-row lock, see
 *    `member-locks.ts`; the UPDATE alone would lock them in scan order), then revoked, before any
 *    member row: an accept holds its invitation row while it waits for the inviter's member row
 *    (see `member-locks.ts` "Joins");
 * 4. in one statement ordered by `("workspaceId", "userId")`: its own member rows, every Owner row
 *    of those workspaces and every member row of the workspaces it owns; the decisions use only
 *    the rows this returned;
 * 5. after the deletes, its remaining BoardMember rows (`deleteBoardMemberships`, never a Board).
 */
export async function removeAllWorkspaceAccess(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<WorkspaceAccessChangedEvent[]> {
  await tx.$queryRaw`
    SELECT 1 FROM "Workspace"
    WHERE "id" IN (
      SELECT "workspaceId" FROM "WorkspaceMember"
      WHERE "userId" = ${userId}::uuid AND "role" = 'OWNER')
    ORDER BY "id"
    FOR UPDATE`;
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
  await tx.$queryRaw`
    SELECT 1 FROM "Invitation"
    WHERE "invitedById" = ${userId}::uuid AND "status" = 'PENDING'
    ORDER BY "id"
    FOR UPDATE`;
  await tx.invitation.updateMany({
    where: { invitedById: userId, status: 'PENDING' },
    data: { status: 'REVOKED' },
  });
  const rows = await tx.$queryRaw<LockedMemberRow[]>`
    SELECT "workspaceId", "userId", "role"::text AS "role" FROM "WorkspaceMember"
    WHERE "userId" = ${userId}::uuid
      OR ("role" = 'OWNER' AND "workspaceId" IN (
        SELECT "workspaceId" FROM "WorkspaceMember" WHERE "userId" = ${userId}::uuid))
      OR "workspaceId" IN (
        SELECT "workspaceId" FROM "WorkspaceMember"
        WHERE "userId" = ${userId}::uuid AND "role" = 'OWNER')
    ORDER BY "workspaceId", "userId"
    FOR UPDATE`;
  const locked = await withActive(tx, rows);
  const soleOwned = locked
    .filter((m) => m.userId === userId && m.role === 'OWNER')
    .filter((own) => !hasOtherActiveOwner(locked, own.workspaceId, userId))
    .map((own) => own.workspaceId);

  // Every member of a deleted workspace loses access; the cascade would drop these rows anyway.
  const removed = await tx.$queryRaw<{ workspaceId: string; userId: string }[]>`
    DELETE FROM "WorkspaceMember"
    WHERE "userId" = ${userId}::uuid OR "workspaceId" = ANY(${soleOwned}::uuid[])
    RETURNING "workspaceId", "userId"`;
  await tx.workspace.deleteMany({ where: { id: { in: soleOwned } } });
  // Its board roles in the workspaces it is removed from (those of deleted ones cascaded).
  await deleteBoardMemberships(tx, userId);
  return removed.map((m) => new WorkspaceAccessChangedEvent(m));
}
