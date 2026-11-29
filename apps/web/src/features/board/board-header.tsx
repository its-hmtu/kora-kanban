import type { BoardSnapshot } from '@kora/shared';
import { Archive, Settings } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useMe } from '@/features/auth/api';
import type { BoardAbilities } from './abilities';
import { ArchiveSheet } from './archive-sheet';
import { BoardSettingsDialog } from './board-settings-dialog';

/**
 * The board's title and visibility, with the archive (viewable by every board role, its restore
 * and delete actions only where the role allows them) and the settings (rename, visibility,
 * members, archive/delete) buttons, hidden unless the caller's role allows what they lead to.
 */
export function BoardHeader({
  snapshot,
  abilities,
}: {
  snapshot: BoardSnapshot;
  abilities: BoardAbilities;
}) {
  const { t } = useTranslation('board');
  const { data: me } = useMe();
  const { board } = snapshot;
  const showSettings = abilities.settings || abilities.manageMembers || abilities.lifecycle;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <h1 className="min-w-0 text-2xl font-semibold tracking-tight break-words">{board.name}</h1>
      <Badge variant="outline">{t(`visibility.${board.visibility}`)}</Badge>
      <div className="ml-auto flex gap-2">
        <ArchiveSheet boardId={board.id} abilities={abilities}>
          <Button variant="outline" size="sm">
            <Archive />
            {t('header.archive')}
          </Button>
        </ArchiveSheet>
        {showSettings ? (
          <BoardSettingsDialog
            board={board}
            members={snapshot.members}
            userId={me?.user.id}
            abilities={abilities}
          >
            <Button variant="outline" size="sm">
              <Settings />
              {t('header.settings')}
            </Button>
          </BoardSettingsDialog>
        ) : null}
      </div>
    </div>
  );
}
