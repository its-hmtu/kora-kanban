import type { Prisma, PrismaClient } from '../../../generated/prisma/client';

/**
 * Marks every PENDING invitation whose `expiresAt` is before `now` EXPIRED; returns how many. One
 * statement whose subquery locks the rows in id order first, like every multi-row lock (see
 * `member-locks.ts`): a plain UPDATE would lock them in scan order and could deadlock with a
 * workspace deletion locking that workspace's invitations by id.
 */
export async function expireInvitations(
  client: PrismaClient | Prisma.TransactionClient,
  now: Date,
): Promise<number> {
  return client.$executeRaw`
    UPDATE "Invitation" SET "status" = 'EXPIRED'
    WHERE "id" IN (
      SELECT "id" FROM "Invitation"
      WHERE "status" = 'PENDING' AND "expiresAt" < ${now}
      ORDER BY "id"
      FOR UPDATE)`;
}
