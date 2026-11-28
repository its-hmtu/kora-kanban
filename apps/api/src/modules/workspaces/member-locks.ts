import type { WorkspaceRole } from '@kora/shared';
import type { Prisma } from '../../generated/prisma/client';

/**
 * Member lock protocol, shared by everything that removes or downgrades an Owner (account
 * deletion, member role change / removal / leave, workspace deletion): lock the affected
 * `WorkspaceMember` rows `FOR UPDATE` in one statement ordered by `("workspaceId", "userId")` and
 * decide only from the rows that statement returned. Postgres re-checks a row that changed while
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
