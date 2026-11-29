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

/**
 * Writes a new version of the invitation row that lands after the rows written before it, both in
 * the heap and in every index (its `tokenHash` changes, so it is not a HOT update): a sequential
 * or index scan then meets it last, whatever its id. Its token no longer works.
 */
export async function rewriteInvitation(id: string): Promise<void> {
  const prisma = await getPrisma();
  await prisma.client.$executeRaw`
    UPDATE "Invitation" SET "tokenHash" = "tokenHash" || '-moved' WHERE "id" = ${id}::uuid`;
}

/** The workspace's invitation ids in physical (sequential scan) order. */
export async function invitationScanOrder(workspaceId: string): Promise<string[]> {
  const prisma = await getPrisma();
  const rows = await prisma.client.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Invitation" WHERE "workspaceId" = ${workspaceId}::uuid ORDER BY ctid`;
  return rows.map((r) => r.id);
}
