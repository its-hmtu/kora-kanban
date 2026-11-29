import { createFileRoute, Outlet } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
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
  const workspace = useMyWorkspaces(me).find((w) => w.slug === workspaceSlug);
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
