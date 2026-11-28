export const WORKSPACE_ACCESS_CHANGED_EVENT = 'workspace.access_changed';

/**
 * Emitted (via `@nestjs/event-emitter`, after the change commits) for each user whose access to a
 * workspace changed: removed, role changed, or the workspace deleted. Realtime (US5) consumes it
 * to drop the user's subscriptions to that workspace's boards.
 */
export class WorkspaceAccessChangedEvent {
  readonly workspaceId: string;
  readonly userId: string;

  constructor(init: { workspaceId: string; userId: string }) {
    this.workspaceId = init.workspaceId;
    this.userId = init.userId;
  }
}
