import { hasWorkspacePermission } from '@kora/shared';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { useBoards } from '@/features/board/api';
import { CreateBoardDialog } from '@/features/board/create-board-dialog';
import { useCurrentWorkspace } from '@/features/workspaces/workspace-context';

export const Route = createFileRoute('/_app/w/$workspaceSlug/')({
  component: WorkspaceHome,
});

function WorkspaceHome() {
  const { t } = useTranslation('workspace');
  const { t: tBoard } = useTranslation('board');
  const workspace = useCurrentWorkspace();
  const boards = useBoards(workspace.id);
  const canCreate = hasWorkspacePermission(workspace.role, 'workspace.boards.create');
  return (
    <div data-testid="workspace-home" className="space-y-4">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">{workspace.name}</h1>
        {canCreate ? (
          <CreateBoardDialog wid={workspace.id}>
            <Button size="sm">{tBoard('create.button')}</Button>
          </CreateBoardDialog>
        ) : null}
      </div>
      <section aria-labelledby="boards-heading" className="space-y-3">
        <h2 id="boards-heading" className="text-lg font-medium">
          {tBoard('list.title')}
        </h2>
        {boards.isError ? (
          <p role="alert" className="text-destructive text-sm">
            {tBoard('list.loadFailed')}
          </p>
        ) : boards.data?.length === 0 ? (
          <div data-testid="boards-empty" className="space-y-1">
            <p className="font-medium">{tBoard('list.empty.title')}</p>
            <p className="text-muted-foreground text-sm">{tBoard('list.empty.description')}</p>
          </div>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {boards.data?.map((board) => (
              <li key={board.id}>
                {/* The board page route arrives with the board view; the path is fixed by the API contract. */}
                <Link
                  to={`/b/${board.id}` as string}
                  className="hover:bg-accent block space-y-1 rounded-lg border p-4"
                >
                  <span className="block font-medium">{board.name}</span>
                  <span className="text-muted-foreground block text-xs">
                    {tBoard(`visibility.${board.visibility}`)}
                    {board.archivedAt ? ` · ${tBoard('list.archived')}` : ''}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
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
