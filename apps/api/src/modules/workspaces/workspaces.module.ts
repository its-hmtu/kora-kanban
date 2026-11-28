import { Module } from '@nestjs/common';
import { WorkspaceAccessResolver } from './workspace-access.resolver';
import { WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

@Module({
  controllers: [WorkspacesController],
  providers: [WorkspaceAccessResolver, WorkspacesService],
  exports: [WorkspaceAccessResolver, WorkspacesService],
})
export class WorkspacesModule {}
