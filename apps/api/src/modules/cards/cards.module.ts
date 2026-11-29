import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BoardsModule } from '../boards/boards.module';
import { CardMoveService } from './card-move.service';
import { CardsController } from './cards.controller';
import { CardsService } from './cards.service';

@Module({
  imports: [AuthModule, BoardsModule],
  controllers: [CardsController],
  providers: [CardsService, CardMoveService],
})
export class CardsModule {}
