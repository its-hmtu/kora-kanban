import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InvitationsController } from './invitations/invitations.controller';
import { InvitationsService } from './invitations/invitations.service';
import { MembersController } from './members/members.controller';
import { MembersService } from './members/members.service';
import { WorkspaceAccessResolver } from './workspace-access.resolver';
import { WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

@Module({
  imports: [AuthModule],
  controllers: [WorkspacesController, MembersController, InvitationsController],
  providers: [WorkspaceAccessResolver, WorkspacesService, MembersService, InvitationsService],
  exports: [WorkspaceAccessResolver, WorkspacesService],
})
export class WorkspacesModule {}
