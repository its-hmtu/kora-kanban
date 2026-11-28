import { getPrisma } from './test-app';

/**
 * Resolves once at least `count` other backends of this database are blocked waiting for a lock
 * in a statement whose text matches `pattern` (ILIKE).
 */
export async function waitForLockWaiter(count = 1, pattern = '%WorkspaceMember%'): Promise<void> {
  const prisma = await getPrisma();
  for (let i = 0; i < 100; i++) {
    const [row] = await prisma.client.$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${pattern}`;
    if (row && row.waiting >= BigInt(count)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`fewer than ${count} statements ever waited for a lock`);
}
