import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { buildLoggerParams } from './common/logging/logger.config';
import { APP_CONFIG, ConfigModule } from './infra/config/config.module';
import type { Env } from './infra/config/env';
import { mailWorkerProviders } from './infra/mail/mail-worker.providers';
import { MaintenanceProcessor } from './infra/maintenance/maintenance.processor';
import { PrismaModule } from './infra/prisma/prisma.module';
import { QueueModule } from './infra/queue/queue.module';
import { CLOCK, systemClock } from './modules/auth/session.service';
import { BoardTxService } from './modules/boards/board-tx.service';
import { ColumnRebalanceProcessor } from './modules/cards/rebalance.processor';

/**
 * Root module of the background worker process (no HTTP). Queue processors are registered here and
 * only here; later batches append their processors to `providers`.
 */
@Module({
  imports: [
    ConfigModule,
    LoggerModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (config: Env) => buildLoggerParams(config.NODE_ENV),
    }),
    PrismaModule,
    QueueModule,
  ],
  providers: [
    ...mailWorkerProviders,
    { provide: CLOCK, useValue: systemClock },
    BoardTxService,
    ColumnRebalanceProcessor,
    MaintenanceProcessor,
  ],
})
export class WorkerModule {}
