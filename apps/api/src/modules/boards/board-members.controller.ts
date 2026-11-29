import { Controller, Delete, Get, Param, Put, Res } from '@nestjs/common';
import {
  boardMemberSchema,
  type BoardMemberDto,
  type BoardMemberInput,
  type WithBoardVersion,
} from '@kora/shared';
import type { Response } from 'express';
import { ClientMutationId } from '../../common/decorators/client-mutation-id.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { ZodBody } from '../../common/pipes/zod-validation.pipe';
import type { AuthUser } from '../auth/auth.types';
import { respond } from './board-dto';
import { BoardMembersService } from './board-members.service';

const BOARD = { resource: 'board', param: 'bid' } as const;

/** contracts/rest-api.md `GET/PUT/DELETE /boards/:bid/members[/:uid]` (FR-014). */
@Controller('boards/:bid/members')
export class BoardMembersController {
  constructor(private readonly members: BoardMembersService) {}

  @RequirePermission('board.view', BOARD)
  @Get()
  list(@Param('bid') bid: string): Promise<BoardMemberDto[]> {
    return this.members.list(bid);
  }

  /** 200 the member with their effective role; 422 not a workspace member / above the ceiling. */
  @RequirePermission('board.members.manage', BOARD)
  @Put(':uid')
  async setRole(
    @Param('bid') bid: string,
    @Param('uid') uid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @ZodBody(boardMemberSchema) body: BoardMemberInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<BoardMemberDto>> {
    return respond(res, await this.members.setRole(bid, user.id, cmid, uid, body));
  }

  /** 200 `{boardVersion}`; 404 when the user has no explicit board role. */
  @RequirePermission('board.members.manage', BOARD)
  @Delete(':uid')
  async remove(
    @Param('bid') bid: string,
    @Param('uid') uid: string,
    @CurrentUser() user: AuthUser,
    @ClientMutationId() cmid: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WithBoardVersion<Record<string, never>>> {
    return respond(res, await this.members.remove(bid, user.id, cmid, uid));
  }
}
