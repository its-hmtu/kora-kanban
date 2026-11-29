import { Controller, Delete, Get, HttpCode, Param, Patch, Post, Res } from '@nestjs/common';
import {
  createBoardSchema,
  deleteBoardSchema,
  updateBoardSchema,
  type BoardArchiveItems,
  type BoardDto,
  type BoardSnapshot,
  type CreateBoardInput,
  type DeleteBoardInput,
  type UpdateBoardInput,
  type WithBoardVersion,
} from '@kora/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { ClientMutationId } from '../../common/decorators/client-mutation-id.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { ZodBody, ZodQuery } from '../../common/pipes/zod-validation.pipe';
import type { AuthUser } from '../auth/auth.types';
import { respond } from './board-dto';
import { BoardsService } from './boards.service';

const WORKSPACE = { resource: 'workspace', param: 'wid' } as const;
const BOARD = { resource: 'board', param: 'bid' } as const;

/** `?archived=true` lists the archived boards instead of the active ones. */
const listBoardsQuery = z.object({
  archived: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

/**
 * contracts/rest-api.md "Boards, columns, labels": `/workspaces/:wid/boards` and `/boards/:bid`.
 * Mutations answer with the board version they produced (`boardVersion`) and the stored status,
 * so a replayed `X-Client-Mutation-Id` answers the same way.
 */
@Controller()
export class BoardsController {
  constructor(private readonly boards: BoardsService) {}

  @RequirePermission('workspace.view', WORKSPACE)
  @Get('workspaces/:wid/boards')
  list(
    @Param('wid') wid: string,
    @CurrentUser() user: AuthUser,
    @ZodQuery(listBoardsQuery) { archived }: z.output<typeof listBoardsQuery>,
  ): Promise<BoardDto[]> {
    return this.boards.list(wid, user.id, archived);
  }

  @RequirePermission('workspace.boards.create', WORKSPACE)
  @Post('workspaces/:wid/boards')
  async create(
    @Param('wid') wid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @ZodBody(createBoardSchema) body: CreateBoardInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<BoardDto>> {
    return respond(res, await this.boards.create(wid, user.id, cmid, body));
  }

  @RequirePermission('board.view', BOARD)
  @Get('boards/:bid')
  snapshot(@Param('bid') bid: string, @CurrentUser() user: AuthUser): Promise<BoardSnapshot> {
    return this.boards.snapshot(bid, user.id);
  }

  @RequirePermission('board.settings', BOARD)
  @Patch('boards/:bid')
  async update(
    @Param('bid') bid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @ZodBody(updateBoardSchema) body: UpdateBoardInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<BoardDto>> {
    return respond(res, await this.boards.update(bid, user.id, cmid, body));
  }

  @RequirePermission('board.lifecycle', BOARD)
  @Post('boards/:bid/archive')
  async archive(
    @Param('bid') bid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<BoardDto>> {
    return respond(res, await this.boards.archive(bid, user.id, cmid));
  }

  @RequirePermission('board.lifecycle', BOARD)
  @Post('boards/:bid/restore')
  async restore(
    @Param('bid') bid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<BoardDto>> {
    return respond(res, await this.boards.restore(bid, user.id, cmid));
  }

  /**
   * Not idempotent through `X-Client-Mutation-Id` (ignored here: nothing is stored once the board
   * and its history are gone). A replayed or retried delete answers 404, which a client must
   * treat as success.
   */
  @RequirePermission('board.lifecycle', BOARD)
  @Delete('boards/:bid')
  @HttpCode(204)
  async delete(
    @Param('bid') bid: string,
    @CurrentUser() user: AuthUser,
    @ZodBody(deleteBoardSchema) body: DeleteBoardInput,
  ): Promise<void> {
    await this.boards.delete(bid, user.id, body);
  }

  @RequirePermission('board.view', BOARD)
  @Get('boards/:bid/archive-items')
  archiveItems(@Param('bid') bid: string): Promise<BoardArchiveItems> {
    return this.boards.archiveItems(bid);
  }
}
