import { Controller, Param, Patch, Post, Res } from '@nestjs/common';
import {
  createColumnSchema,
  updateColumnSchema,
  type ArchivedColumnDto,
  type ColumnDto,
  type CreateColumnInput,
  type UpdateColumnInput,
  type WithBoardVersion,
} from '@kora/shared';
import type { Response } from 'express';
import { ClientMutationId } from '../../common/decorators/client-mutation-id.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { ZodBody } from '../../common/pipes/zod-validation.pipe';
import type { AuthUser } from '../auth/auth.types';
import { respond } from '../boards/board-dto';
import { ColumnsService } from './columns.service';

const BOARD = { resource: 'board', param: 'bid' } as const;
const COLUMN = { resource: 'column', param: 'cid' } as const;

/** contracts/rest-api.md `POST /boards/:bid/columns`, `PATCH /columns/:cid`, archive / restore. */
@Controller()
export class ColumnsController {
  constructor(private readonly columns: ColumnsService) {}

  @RequirePermission('board.columns.write', BOARD)
  @Post('boards/:bid/columns')
  async create(
    @Param('bid') bid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @ZodBody(createColumnSchema) body: CreateColumnInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<ColumnDto>> {
    return respond(res, await this.columns.create(bid, user.id, cmid, body));
  }

  @RequirePermission('board.columns.write', COLUMN)
  @Patch('columns/:cid')
  async update(
    @Param('cid') cid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @ZodBody(updateColumnSchema) body: UpdateColumnInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<ColumnDto>> {
    return respond(res, await this.columns.update(cid, user.id, cmid, body));
  }

  @RequirePermission('board.columns.archive', COLUMN)
  @Post('columns/:cid/archive')
  async archive(
    @Param('cid') cid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<ArchivedColumnDto>> {
    return respond(res, await this.columns.archive(cid, user.id, cmid));
  }

  @RequirePermission('board.columns.archive', COLUMN)
  @Post('columns/:cid/restore')
  async restore(
    @Param('cid') cid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<ColumnDto & { archivedAt: null }>> {
    return respond(res, await this.columns.restore(cid, user.id, cmid));
  }
}
