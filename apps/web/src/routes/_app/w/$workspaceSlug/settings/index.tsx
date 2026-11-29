import { createFileRoute, Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { DeleteWorkspace } from '@/features/workspaces/delete-workspace';
import { RenameWorkspaceForm } from '@/features/workspaces/rename-workspace-form';
import { useCurrentWorkspace } from '@/features/workspaces/workspace-context';
import { hasWorkspacePermission } from '@kora/shared';

export const Route = createFileRoute('/_app/w/$workspaceSlug/settings/')({
  component: GeneralSettingsPage,
});

function GeneralSettingsPage() {
  const { t } = useTranslation('workspace');
  const workspace = useCurrentWorkspace();
  return (
    <div data-testid="workspace-settings" className="mx-auto max-w-xl space-y-10">
      <h1 className="text-2xl font-semibold tracking-tight">{t('settings.title')}</h1>
      <Link
        to="/w/$workspaceSlug/settings/members"
        params={{ workspaceSlug: workspace.slug }}
        className="block text-sm underline"
      >
        {t('settings.members')}
      </Link>
      <RenameWorkspaceForm workspace={workspace} />
      {hasWorkspacePermission(workspace.role, 'workspace.delete') ? (
        <DeleteWorkspace workspace={workspace} />
      ) : null}
    </div>
  );
}
