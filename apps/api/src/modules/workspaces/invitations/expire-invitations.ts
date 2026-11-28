import type { Prisma, PrismaClient } from '../../../generated/prisma/client';

/** Marks every PENDING invitation whose `expiresAt` is before `now` EXPIRED; returns how many. */
export async function expireInvitations(
  client: PrismaClient | Prisma.TransactionClient,
  now: Date,
): Promise<number> {
  const { count } = await client.invitation.updateMany({
    where: { status: 'PENDING', expiresAt: { lt: now } },
    data: { status: 'EXPIRED' },
  });
  return count;
}
