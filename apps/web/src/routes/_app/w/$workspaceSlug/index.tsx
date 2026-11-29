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
      {/* Every member: the member list (and Leave) and the settings, read-only without rename. */}
      <nav className="flex gap-4 text-sm">
        <Link
          to="/w/$workspaceSlug/settings/members"
          params={{ workspaceSlug: workspace.slug }}
          className="underline"
        >
          {t('home.members')}
        </Link>
        <Link
          to="/w/$workspaceSlug/settings"
          params={{ workspaceSlug: workspace.slug }}
          className="underline"
        >
          {t('home.settings')}
        </Link>
      </nav>
    </div>
  );
}
