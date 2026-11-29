import type { Job, Queue } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EXPIRE_INVITATIONS_JOB,
  EXPIRE_INVITATIONS_SCHEDULE,
  MaintenanceProcessor,
} from '../../src/infra/maintenance/maintenance.processor';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import {
  REBALANCE_COLUMN_JOB,
  type ColumnRebalanceProcessor,
} from '../../src/modules/cards/rebalance.processor';
import { expireInvitations } from '../../src/modules/workspaces/invitations/expire-invitations';
import { createUser, createWorkspace } from '../setup/factories';
import { closeHarness, getPrisma, resetDb } from '../setup/test-app';

let prisma: PrismaService;

beforeAll(async () => {
  prisma = await getPrisma();
});
beforeEach(resetDb);
afterAll(closeHarness);

const NOW = new Date('2026-11-28T03:00:00.000Z');

async function invitation(status: 'PENDING' | 'ACCEPTED' | 'REVOKED', expiresAt: Date) {
  const inviter = await createUser();
  const ws = await createWorkspace({ createdById: inviter.id });
  return prisma.client.invitation.create({
    data: {
      workspaceId: ws.id,
      role: 'MEMBER',
      tokenHash: `hash-${Math.random()}`,
      invitedById: inviter.id,
      expiresAt,
      status,
    },
  });
}

const statusOf = async (id: string) =>
  (await prisma.client.invitation.findUniqueOrThrow({ where: { id } })).status;

describe('expireInvitations', () => {
  it('marks pending invites past their expiry EXPIRED and leaves the rest alone', async () => {
    const past = new Date(NOW.getTime() - 1);
    const stale = await invitation('PENDING', past);
    const current = await invitation('PENDING', new Date(NOW.getTime() + 60_000));
    const atNow = await invitation('PENDING', NOW);
    const accepted = await invitation('ACCEPTED', past);
    const revoked = await invitation('REVOKED', past);

    expect(await expireInvitations(prisma.client, NOW)).toBe(1);
    expect(await statusOf(stale.id)).toBe('EXPIRED');
    expect(await statusOf(current.id)).toBe('PENDING');
    expect(await statusOf(atNow.id)).toBe('PENDING');
    expect(await statusOf(accepted.id)).toBe('ACCEPTED');
    expect(await statusOf(revoked.id)).toBe('REVOKED');
  });
});

describe('MaintenanceProcessor', () => {
  const scheduled: unknown[][] = [];
  const queue = {
    upsertJobScheduler: async (...args: unknown[]) => void scheduled.push(args),
  } as unknown as Queue;
  const rebalanced: string[] = [];
  const rebalancer = {
    run: async (columnId: string) => void rebalanced.push(columnId),
  } as unknown as ColumnRebalanceProcessor;
  const processor = () => new MaintenanceProcessor(prisma, { now: () => NOW }, queue, rebalancer);

  it('runs the invitation expiry job with the clock time', async () => {
    const stale = await invitation('PENDING', new Date(NOW.getTime() - 1));
    await processor().process({ name: EXPIRE_INVITATIONS_JOB } as Job);
    expect(await statusOf(stale.id)).toBe('EXPIRED');
  });

  it('hands a rebalance-column job to the column rebalancer', async () => {
    rebalanced.length = 0;
    await processor().process({
      name: REBALANCE_COLUMN_JOB,
      data: { columnId: 'c-1' },
    } as Job);
    expect(rebalanced).toEqual(['c-1']);
  });

  it('fails on an unknown job name', async () => {
    await expect(processor().process({ name: 'nope' } as Job)).rejects.toThrow(/nope/);
  });

  it('schedules the expiry job daily on bootstrap', async () => {
    scheduled.length = 0;
    await processor().onApplicationBootstrap();
    expect(scheduled).toEqual([
      [
        EXPIRE_INVITATIONS_JOB,
        { pattern: EXPIRE_INVITATIONS_SCHEDULE },
        { name: EXPIRE_INVITATIONS_JOB },
      ],
    ]);
    expect(EXPIRE_INVITATIONS_SCHEDULE).toBe('0 3 * * *');
  });
});
