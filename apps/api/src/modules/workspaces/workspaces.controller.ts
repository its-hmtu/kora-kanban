import { Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import {
  createWorkspaceSchema,
  deleteWorkspaceSchema,
  updateWorkspaceSchema,
  type CreateWorkspaceInput,
  type DeleteWorkspaceInput,
  type UpdateWorkspaceInput,
  type WorkspaceDetail,
  type WorkspaceSummary,
} from '@kora/shared';
import { CurrentSession, CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { ZodBody } from '../../common/pipes/zod-validation.pipe';
import type { AuthUser, SessionInfo } from '../auth/auth.types';
import { WorkspacesService } from './workspaces.service';

const WORKSPACE = { resource: 'workspace', param: 'wid' } as const;

/** contracts/rest-api.md "Workspaces & members": `/workspaces` and `/workspaces/:wid`. */
@Controller('workspaces')
export class WorkspacesController {
  constructor(private readonly workspaces: WorkspacesService) {}

  @Get()
  list(@CurrentUser() user: AuthUser): Promise<WorkspaceSummary[]> {
    return this.workspaces.listForUser(user.id);
  }

  @Post()
  create(
    @CurrentUser() user: AuthUser,
    @CurrentSession() session: SessionInfo,
    @ZodBody(createWorkspaceSchema) body: CreateWorkspaceInput,
  ): Promise<WorkspaceDetail> {
    return this.workspaces.create(user.id, session.id, body);
  }

  @RequirePermission('workspace.view', WORKSPACE)
  @Get(':wid')
  get(@Param('wid') wid: string, @CurrentUser() user: AuthUser): Promise<WorkspaceDetail> {
    return this.workspaces.get(wid, user.id);
  }

  @RequirePermission('workspace.rename', WORKSPACE)
  @Patch(':wid')
  rename(
    @Param('wid') wid: string,
    @CurrentUser() user: AuthUser,
    @ZodBody(updateWorkspaceSchema) body: UpdateWorkspaceInput,
  ): Promise<WorkspaceDetail> {
    return this.workspaces.rename(wid, user.id, body);
  }

  @RequirePermission('workspace.delete', WORKSPACE)
  @Delete(':wid')
  @HttpCode(204)
  async delete(
    @Param('wid') wid: string,
    @ZodBody(deleteWorkspaceSchema) body: DeleteWorkspaceInput,
  ): Promise<void> {
    await this.workspaces.delete(wid, body);
  }
}
