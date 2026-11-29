import { Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  createInvitationSchema,
  type AcceptInvitationResult,
  type CreateInvitationInput,
  type InvitationDto,
  type InvitationPreview,
} from '@kora/shared';
import { CurrentSession, CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Public } from '../../../common/decorators/public.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { ZodBody } from '../../../common/pipes/zod-validation.pipe';
import {
  AuthThrottle,
  InviteEmailThrottle,
} from '../../../infra/throttler/use-throttler.decorator';
import type { AuthUser, SessionInfo } from '../../auth/auth.types';
import { InvitationsService } from './invitations.service';

const WORKSPACE = { resource: 'workspace', param: 'wid' } as const;

/**
 * contracts/rest-api.md "Workspaces & members": `/workspaces/:wid/invitations[/:iid]` (managed with
 * the invite permission) and `/invitations/:token` (preview and accept by token; rate limited
 * against token guessing).
 */
@Controller()
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  @RequirePermission('workspace.members.invite', WORKSPACE)
  @Get('workspaces/:wid/invitations')
  list(@Param('wid') wid: string): Promise<InvitationDto[]> {
    return this.invitations.list(wid);
  }

  /** Email invites: 30 per inviter per hour, and the inviter's own email must be verified. */
  @RequirePermission('workspace.members.invite', WORKSPACE)
  @InviteEmailThrottle()
  @Post('workspaces/:wid/invitations')
  create(
    @Param('wid') wid: string,
    @CurrentUser() user: AuthUser,
    @CurrentSession() session: SessionInfo,
    @ZodBody(createInvitationSchema) body: CreateInvitationInput,
  ): Promise<{ invitation: InvitationDto; url: string }> {
    return this.invitations.create(wid, user.id, session.id, body);
  }

  @RequirePermission('workspace.members.invite', WORKSPACE)
  @Delete('workspaces/:wid/invitations/:iid')
  @HttpCode(204)
  async revoke(@Param('wid') wid: string, @Param('iid') iid: string): Promise<void> {
    await this.invitations.revoke(wid, iid);
  }

  @Public()
  @AuthThrottle()
  @Get('invitations/:token')
  preview(@Param('token') token: string): Promise<InvitationPreview> {
    return this.invitations.preview(token);
  }

  /** Any signed-in user holding the token; email invites check the address in the service. */
  @AuthThrottle()
  @Post('invitations/:token/accept')
  @HttpCode(200)
  accept(
    @Param('token') token: string,
    @CurrentUser() user: AuthUser,
    @CurrentSession() session: SessionInfo,
  ): Promise<AcceptInvitationResult> {
    return this.invitations.accept(token, user.id, session.id);
  }
}
