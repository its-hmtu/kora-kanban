import { hasWorkspacePermission } from '@kora/shared';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { useCurrentWorkspace } from '@/features/workspaces/workspace-context';

export const Route = createFileRoute('/_app/w/$workspaceSlug/')({
  component: WorkspaceHome,
});

// Placeholder: US3 replaces the text below with the board list.
function WorkspaceHome() {
  const { t } = useTranslation('workspace');
  const workspace = useCurrentWorkspace();
  return (
    <div data-testid="workspace-home" className="space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">{workspace.name}</h1>
      <p className="text-muted-foreground text-sm">{t('home.boardsPlaceholder')}</p>
      {hasWorkspacePermission(workspace.role, 'workspace.rename') ? (
        <Link
          to="/w/$workspaceSlug/settings"
          params={{ workspaceSlug: workspace.slug }}
          className="text-sm underline"
        >
          {t('home.settings')}
        </Link>
      ) : null}
    </div>
  );
}
