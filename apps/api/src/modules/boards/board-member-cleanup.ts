import { Prisma } from '../../generated/prisma/client';

/**
 * Inside the caller's transaction, deletes `userId`'s BoardMember rows: on the boards of
 * `workspaceId`, or everywhere when it is omitted. For paths that take a user's workspace access
 * away (member removal or leave, `DELETE /me`, OAuth takeover), after their member-row locks.
 *
 * Locks only the BoardMember rows, in key order (one statement, like every multi-row lock in
 * `member-locks.ts`), never their Board: those callers may hold a User or WorkspaceMember row, and
 * board mutations hold a Board row while they take User locks through foreign keys.
 */
export async function deleteBoardMemberships(
  tx: Prisma.TransactionClient,
  userId: string,
  workspaceId?: string,
): Promise<void> {
  const inWorkspace = workspaceId
    ? Prisma.sql`AND "boardId" IN (SELECT "id" FROM "Board" WHERE "workspaceId" = ${workspaceId}::uuid)`
    : Prisma.empty;
  await tx.$executeRaw`
    DELETE FROM "BoardMember"
    WHERE "userId" = ${userId}::uuid AND "boardId" IN (
      SELECT "boardId" FROM "BoardMember"
      WHERE "userId" = ${userId}::uuid ${inWorkspace}
      ORDER BY "boardId"
      FOR UPDATE)`;
}
