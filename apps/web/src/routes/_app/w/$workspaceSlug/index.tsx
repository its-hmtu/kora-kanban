import { hasWorkspacePermission, type BoardDto } from '@kora/shared';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { useArchivedBoards, useBoards } from '@/features/board/api';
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
  const [showArchived, setShowArchived] = useState(false);
  const archived = useArchivedBoards(workspace.id, showArchived);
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
        {boards.isPending ? (
          <p className="text-muted-foreground text-sm">{tBoard('list.loading')}</p>
        ) : boards.isError ? (
          <p role="alert" className="text-destructive text-sm">
            {tBoard('list.loadFailed')}
          </p>
        ) : boards.data.length === 0 ? (
          <div data-testid="boards-empty" className="space-y-1">
            <p className="font-medium">{tBoard('list.empty.title')}</p>
            <p className="text-muted-foreground text-sm">{tBoard('list.empty.description')}</p>
          </div>
        ) : (
          <BoardLinks boards={boards.data} />
        )}
      </section>
      {/* Archived boards are reachable only from here once their page has been left. */}
      <div className="space-y-3">
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={showArchived}
          aria-controls="archived-boards"
          onClick={() => setShowArchived((shown) => !shown)}
        >
          {tBoard(showArchived ? 'list.archivedBoards.hide' : 'list.archivedBoards.show')}
        </Button>
        {showArchived ? (
          <section
            id="archived-boards"
            aria-labelledby="archived-boards-heading"
            className="space-y-3"
          >
            <h2 id="archived-boards-heading" className="text-lg font-medium">
              {tBoard('list.archivedBoards.title')}
            </h2>
            {archived.isPending ? (
              <p className="text-muted-foreground text-sm">{tBoard('list.loading')}</p>
            ) : archived.isError ? (
              <p role="alert" className="text-destructive text-sm">
                {tBoard('list.archivedBoards.loadFailed')}
              </p>
            ) : archived.data.length === 0 ? (
              <p className="text-muted-foreground text-sm">{tBoard('list.archivedBoards.empty')}</p>
            ) : (
              <BoardLinks boards={archived.data} />
            )}
          </section>
        ) : null}
      </div>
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

function BoardLinks({ boards }: { boards: BoardDto[] }) {
  const { t: tBoard } = useTranslation('board');
  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {boards.map((board) => (
        <li key={board.id}>
          <Link
            to="/b/$boardId"
            params={{ boardId: board.id }}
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
  );
}
