import { createFileRoute, Navigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { CreateWorkspaceDialog } from '@/features/workspaces/workspace-switcher';
import { useMyWorkspaces } from '@/features/workspaces/workspace-context';

export const Route = createFileRoute('/_app/')({
  component: AppIndex,
});

// `/` opens my first workspace; with none, it offers to create one.
function AppIndex() {
  const { t } = useTranslation('workspace');
  const { me } = Route.useRouteContext();
  const first = useMyWorkspaces(me)[0];
  if (first) {
    return <Navigate to="/w/$workspaceSlug" params={{ workspaceSlug: first.slug }} replace />;
  }
  return (
    <div data-testid="index-page" className="mx-auto max-w-md space-y-4 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">{t('empty.title')}</h1>
      <p className="text-muted-foreground text-sm">{t('empty.description')}</p>
      <CreateWorkspaceDialog>
        <Button>{t('switcher.create')}</Button>
      </CreateWorkspaceDialog>
    </div>
  );
}
