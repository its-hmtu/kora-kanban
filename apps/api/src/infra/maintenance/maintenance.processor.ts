import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { CLOCK, type Clock } from '../../modules/auth/session.service';
import {
  ColumnRebalanceProcessor,
  REBALANCE_COLUMN_JOB,
  type RebalanceColumnJob,
} from '../../modules/cards/rebalance.processor';
import { expireInvitations } from '../../modules/workspaces/invitations/expire-invitations';
import { PrismaService } from '../prisma/prisma.service';
import type { QueueName } from '../queue/queues';

export const MAINTENANCE_QUEUE = 'maintenance' satisfies QueueName;

/** Job (and job scheduler id) that marks lapsed invitations EXPIRED. */
export const EXPIRE_INVITATIONS_JOB = 'expire-invitations';
/** Daily at 03:00 (server time). */
export const EXPIRE_INVITATIONS_SCHEDULE = '0 3 * * *';

/**
 * The one consumer of the `maintenance` queue (dispatches on the job name). Registered in the
 * worker process only; on bootstrap it upserts its repeatable jobs (idempotent across restarts).
 */
@Processor(MAINTENANCE_QUEUE)
export class MaintenanceProcessor extends WorkerHost implements OnApplicationBootstrap {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @InjectQueue(MAINTENANCE_QUEUE) private readonly queue: Queue,
    private readonly rebalancer: ColumnRebalanceProcessor,
  ) {
    super();
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      EXPIRE_INVITATIONS_JOB,
      { pattern: EXPIRE_INVITATIONS_SCHEDULE },
      { name: EXPIRE_INVITATIONS_JOB },
    );
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case EXPIRE_INVITATIONS_JOB:
        await expireInvitations(this.prisma.client, this.clock.now());
        return;
      case REBALANCE_COLUMN_JOB:
        await this.rebalancer.run((job.data as RebalanceColumnJob).columnId);
        return;
      default:
        throw new Error(`Unknown maintenance job: ${job.name}`);
    }
  }
}
