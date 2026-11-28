import { Module } from '@nestjs/common';
import { WorkspaceAccessResolver } from './workspace-access.resolver';

@Module({
  providers: [WorkspaceAccessResolver],
  exports: [WorkspaceAccessResolver],
})
export class WorkspacesModule {}
