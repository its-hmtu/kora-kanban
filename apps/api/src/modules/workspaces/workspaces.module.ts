import { Module } from '@nestjs/common';
import { MembersController } from './members/members.controller';
import { MembersService } from './members/members.service';
import { WorkspaceAccessResolver } from './workspace-access.resolver';
import { WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

@Module({
  controllers: [WorkspacesController, MembersController],
  providers: [WorkspaceAccessResolver, WorkspacesService, MembersService],
  exports: [WorkspaceAccessResolver, WorkspacesService],
})
export class WorkspacesModule {}
