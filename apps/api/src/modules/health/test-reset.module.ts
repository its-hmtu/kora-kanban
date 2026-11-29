import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { TestResetController } from './test-reset.controller';
import { TestSessionController } from './test-session.controller';

/** Test-only routes (`/__test/reset`, `/__test/session`); AppModule imports this only when NODE_ENV=test. */
@Module({ imports: [AuthModule], controllers: [TestResetController, TestSessionController] })
export class TestResetModule {}
