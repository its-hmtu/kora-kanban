import { hasWorkspacePermission } from '@kora/shared';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { InviteDialog } from '@/features/workspaces/invite-dialog';
import { MembersTable } from '@/features/workspaces/members-table';
import { PendingInvites } from '@/features/workspaces/pending-invites';
import { useCurrentWorkspace } from '@/features/workspaces/workspace-context';

export const Route = createFileRoute('/_app/w/$workspaceSlug/settings/members')({
  component: MembersPage,
});

function MembersPage() {
  const { t } = useTranslation('workspace');
  const workspace = useCurrentWorkspace();
  const canInvite = hasWorkspacePermission(workspace.role, 'workspace.members.invite');
  return (
    <div data-testid="workspace-members" className="mx-auto max-w-2xl space-y-8">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">{t('members.title')}</h1>
        {canInvite ? <InviteDialog workspace={workspace} /> : null}
      </div>
      <MembersTable workspace={workspace} />
      {canInvite ? <PendingInvites wid={workspace.id} /> : null}
      <Link
        to="/w/$workspaceSlug/settings"
        params={{ workspaceSlug: workspace.slug }}
        className="text-sm underline"
      >
        {t('members.back')}
      </Link>
    </div>
  );
}
