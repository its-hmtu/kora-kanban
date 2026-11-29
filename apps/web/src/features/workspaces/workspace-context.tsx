import type { WorkspaceSummary } from '@kora/shared';
import { createContext, useContext } from 'react';
import { useMe } from '@/features/auth/api';
import type { Me } from '@/lib/me';

const WorkspaceContext = createContext<WorkspaceSummary | null>(null);

export const WorkspaceProvider = WorkspaceContext.Provider;

/** The workspace named by the URL's `$workspaceSlug`; only valid under the slug layout route. */
export function useCurrentWorkspace(): WorkspaceSummary {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error('useCurrentWorkspace must be used inside a workspace route');
  return workspace;
}

/** The user's workspaces from the live profile, falling back to the route-context snapshot. */
export function useMyWorkspaces(initial: Me): WorkspaceSummary[] {
  return (useMe().data ?? initial).workspaces;
}
