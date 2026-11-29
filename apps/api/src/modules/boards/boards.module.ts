import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BoardAccessResolver, CardAccessResolver } from './board-access.resolver';
import { BoardTxService } from './board-tx.service';

@Module({
  imports: [AuthModule],
  providers: [BoardTxService, BoardAccessResolver, CardAccessResolver],
  exports: [BoardTxService, BoardAccessResolver, CardAccessResolver],
})
export class BoardsModule {}
