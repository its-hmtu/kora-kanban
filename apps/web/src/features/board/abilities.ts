import { hasBoardPermission, type BoardRole } from '@kora/shared';

/** What the board UI offers; the API enforces the same rules. */
export interface BoardAbilities {
  /** Create, edit and move cards. */
  writeCards: boolean;
  /** Rename, recategorize and reorder columns. */
  writeColumns: boolean;
  archiveColumns: boolean;
}

/** From the caller's effective role; an archived board is read-only for everyone. */
export function boardAbilities(role: BoardRole, archived: boolean): BoardAbilities {
  const can = (permission: Parameters<typeof hasBoardPermission>[1]) =>
    !archived && hasBoardPermission(role, permission);
  return {
    writeCards: can('board.cards.write'),
    writeColumns: can('board.columns.write'),
    archiveColumns: can('board.columns.archive'),
  };
}
