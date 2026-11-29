import { Controller, Delete, Get, Param, Patch, Post, Res } from '@nestjs/common';
import {
  createCardSchema,
  moveCardSchema,
  updateCardSchema,
  type CardDetail,
  type CardSummary,
  type CreateCardInput,
  type MoveCardInput,
  type MoveCardResult,
  type UpdateCardInput,
  type WithBoardVersion,
} from '@kora/shared';
import type { Response } from 'express';
import { ClientMutationId } from '../../common/decorators/client-mutation-id.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { ZodBody } from '../../common/pipes/zod-validation.pipe';
import type { AuthUser } from '../auth/auth.types';
import { respond } from '../boards/board-dto';
import { CardMoveService } from './card-move.service';
import { CardsService } from './cards.service';

const COLUMN = { resource: 'column', param: 'cid' } as const;
const CARD = { resource: 'card', param: 'id' } as const;

/** contracts/rest-api.md "Cards & details" (core): create, read, rename, move, archive, delete. */
@Controller()
export class CardsController {
  constructor(
    private readonly cards: CardsService,
    private readonly moves: CardMoveService,
  ) {}

  @RequirePermission('board.cards.write', COLUMN)
  @Post('columns/:cid/cards')
  async create(
    @Param('cid') cid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @ZodBody(createCardSchema) body: CreateCardInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<CardSummary>> {
    return respond(res, await this.cards.create(cid, user.id, cmid, body));
  }

  @RequirePermission('board.view', CARD)
  @Get('cards/:id')
  get(@Param('id') id: string): Promise<CardDetail> {
    return this.cards.get(id);
  }

  @RequirePermission('board.cards.write', CARD)
  @Patch('cards/:id')
  async update(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @ZodBody(updateCardSchema) body: UpdateCardInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<CardDetail>> {
    return respond(res, await this.cards.update(id, user.id, cmid, body));
  }

  /** 200 `{position, boardVersion}`. */
  @RequirePermission('board.cards.write', CARD)
  @Post('cards/:id/move')
  async move(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @ZodBody(moveCardSchema) body: MoveCardInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<MoveCardResult>> {
    return respond(res, await this.moves.move(id, user.id, cmid, body));
  }

  @RequirePermission('board.cards.archive', CARD)
  @Post('cards/:id/archive')
  async archive(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<CardDetail>> {
    return respond(res, await this.cards.archive(id, user.id, cmid));
  }

  @RequirePermission('board.cards.archive', CARD)
  @Post('cards/:id/restore')
  async restore(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<CardDetail>> {
    return respond(res, await this.cards.restore(id, user.id, cmid));
  }

  /** 200 `{boardVersion}` once archived; a live card is 409, a retry after success 404. */
  @RequirePermission('board.cards.delete', CARD)
  @Delete('cards/:id')
  async delete(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<object>> {
    return respond(res, await this.cards.delete(id, user.id, cmid));
  }
}
