import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BoardAccessResolver, CardAccessResolver } from './board-access.resolver';
import { BoardMembersController } from './board-members.controller';
import { BoardMembersService } from './board-members.service';
import { BoardTxService } from './board-tx.service';
import { BoardsController } from './boards.controller';
import { BoardsService } from './boards.service';

@Module({
  imports: [AuthModule],
  controllers: [BoardsController, BoardMembersController],
  providers: [
    BoardTxService,
    BoardAccessResolver,
    CardAccessResolver,
    BoardsService,
    BoardMembersService,
  ],
  exports: [BoardTxService, BoardAccessResolver, CardAccessResolver],
})
export class BoardsModule {}
