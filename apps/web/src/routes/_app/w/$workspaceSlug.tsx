import { useIsMutating } from '@tanstack/react-query';
import { createFileRoute, Outlet } from '@tanstack/react-router';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { deleteWorkspaceMutationKey, leaveWorkspaceMutationKey } from '@/features/workspaces/api';
import { useMyWorkspaces, WorkspaceProvider } from '@/features/workspaces/workspace-context';

// Resolves the slug against my memberships (GET /me): an unknown slug, or one I cannot see,
// is a not-found view rather than an API error.
export const Route = createFileRoute('/_app/w/$workspaceSlug')({
  component: WorkspaceLayout,
});

function WorkspaceLayout() {
  const { t } = useTranslation('workspace');
  const { workspaceSlug } = Route.useParams();
  const { me } = Route.useRouteContext();
  const found = useMyWorkspaces(me).find((w) => w.slug === workspaceSlug);
  // While a delete or leave is settling the workspace is already gone from the profile but the page is
  // still on screen until the navigation lands: keep showing it instead of "not found".
  const last = useRef(found);
  if (found) last.current = found;
  const deleting =
    useIsMutating({ mutationKey: deleteWorkspaceMutationKey }) +
      useIsMutating({ mutationKey: leaveWorkspaceMutationKey }) >
    0;
  const workspace = found ?? (deleting ? last.current : undefined);
  if (!workspace) {
    return (
      <div data-testid="workspace-not-found" className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">{t('notFound.title')}</h1>
        <p className="text-muted-foreground text-sm">{t('notFound.description')}</p>
      </div>
    );
  }
  return (
    <WorkspaceProvider value={workspace}>
      <Outlet />
    </WorkspaceProvider>
  );
}
