import { Controller, Delete, Get, HttpCode, Param, Patch } from '@nestjs/common';
import {
  updateMemberRoleSchema,
  type UpdateMemberRoleInput,
  type WorkspaceMemberDto,
} from '@kora/shared';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { ZodBody } from '../../../common/pipes/zod-validation.pipe';
import type { AuthUser } from '../../auth/auth.types';
import { MembersService } from './members.service';

const WORKSPACE = { resource: 'workspace', param: 'wid' } as const;

/** contracts/rest-api.md "Workspaces & members": `/workspaces/:wid/members[/:uid]`. */
@Controller('workspaces/:wid/members')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  @RequirePermission('workspace.view', WORKSPACE)
  @Get()
  list(@Param('wid') wid: string): Promise<WorkspaceMemberDto[]> {
    return this.members.list(wid);
  }

  @RequirePermission('workspace.members.manage', WORKSPACE)
  @Patch(':uid')
  changeRole(
    @Param('wid') wid: string,
    @Param('uid') uid: string,
    @CurrentUser() user: AuthUser,
    @ZodBody(updateMemberRoleSchema) body: UpdateMemberRoleInput,
  ): Promise<WorkspaceMemberDto> {
    return this.members.changeRole(wid, user.id, uid, body);
  }

  /** Every member may leave (uid = caller); the service checks removing someone else. */
  @RequirePermission('workspace.view', WORKSPACE)
  @Delete(':uid')
  @HttpCode(204)
  async remove(
    @Param('wid') wid: string,
    @Param('uid') uid: string,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    await this.members.remove(wid, user.id, uid);
  }
}
