import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { EmailProcessor } from '../../src/infra/mail/email.processor';
import { MailModule } from '../../src/infra/mail/mail.module';
import { MailService } from '../../src/infra/mail/mail.service';
import { MAIL_TRANSPORT, type MailMessage } from '../../src/infra/mail/mail.transport';
import {
  EXPIRE_INVITATIONS_JOB,
  MaintenanceProcessor,
} from '../../src/infra/maintenance/maintenance.processor';
import { rebalance } from '@kora/shared';
import { POSITION_ORDER } from '../../src/modules/boards/board-dto';
import { REBALANCE_COLUMN_JOB, rebalanceJobId } from '../../src/modules/cards/rebalance.processor';
import { WorkerModule } from '../../src/worker.module';
import { createBoard, createCard, createColumn } from '../setup/factories';
import { closeHarness, getPrisma, resetDb } from '../setup/test-app';

const sent: MailMessage[] = [];
let moduleRef: TestingModule;

beforeAll(async () => {
  await getPrisma(); // sets the harness env
  moduleRef = await Test.createTestingModule({ imports: [WorkerModule, MailModule] })
    .overrideProvider(MAIL_TRANSPORT)
    .useValue({ send: async (m: MailMessage) => void sent.push(m) })
    .compile();
  await moduleRef.init();
});

beforeEach(async () => {
  await resetDb();
  sent.length = 0;
});

afterAll(async () => {
  await moduleRef?.close();
  await closeHarness();
});

describe('WorkerModule', () => {
  it('registers the email processor', () => {
    expect(moduleRef.get(EmailProcessor)).toBeInstanceOf(EmailProcessor);
  });

  it('registers the maintenance processor and its daily invitation expiry schedule', async () => {
    const processor = moduleRef.get(MaintenanceProcessor);
    expect(processor).toBeInstanceOf(MaintenanceProcessor);
    await processor.onApplicationBootstrap(); // beforeEach flushed the schedule made at init
    const queue = moduleRef.get<Queue>(getQueueToken('maintenance'));
    expect(await queue.getJobSchedulers()).toEqual([
      expect.objectContaining({ key: EXPIRE_INVITATIONS_JOB, pattern: '0 3 * * *' }),
    ]);
  });

  it('consumes a queued rebalance-column job end to end', async () => {
    const prisma = await getPrisma();
    const board = await createBoard();
    const column = await createColumn(board.id);
    await createCard(column.id, { position: 'a0' });
    await createCard(column.id, { position: `a0${'0'.repeat(50)}V` });
    const queue = moduleRef.get<Queue>(getQueueToken('maintenance'));
    await queue.add(
      REBALANCE_COLUMN_JOB,
      { columnId: column.id },
      { jobId: rebalanceJobId(column.id), removeOnComplete: true },
    );
    const positions = async () =>
      (
        await prisma.client.card.findMany({
          where: { columnId: column.id },
          orderBy: POSITION_ORDER,
        })
      ).map((c) => c.position);
    await expect.poll(positions, { timeout: 10_000 }).toEqual(rebalance(2));
  });

  it('consumes a queued email end to end', async () => {
    await moduleRef.get(MailService).send({
      to: 'ada@example.com',
      template: 'verify-email',
      props: { name: 'Ada', url: 'https://kora.test/verify' },
      locale: 'en',
    });
    await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(1);
    expect(sent[0]?.to).toBe('ada@example.com');
  });
});
