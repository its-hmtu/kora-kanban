import { hasBoardPermission, type BoardRole } from '@kora/shared';

/** What the board UI offers; the API enforces the same rules. */
export interface BoardAbilities {
  /** Create, edit and move cards. */
  writeCards: boolean;
  /** Rename, recategorize and reorder columns. */
  writeColumns: boolean;
  archiveColumns: boolean;
  /** Restore archived cards. */
  archiveCards: boolean;
  /** Permanently delete archived cards. */
  deleteCards: boolean;
  /** Rename the board and change its visibility. */
  settings: boolean;
  /** Add, re-role and remove board members. */
  manageMembers: boolean;
  /** Archive, restore and delete the board; these still work on an archived board. */
  lifecycle: boolean;
}

/** From the caller's effective role; an archived board is read-only for everyone. */
export function boardAbilities(role: BoardRole, archived: boolean): BoardAbilities {
  const has = (permission: Parameters<typeof hasBoardPermission>[1]) =>
    hasBoardPermission(role, permission);
  const can = (permission: Parameters<typeof hasBoardPermission>[1]) =>
    !archived && has(permission);
  return {
    writeCards: can('board.cards.write'),
    writeColumns: can('board.columns.write'),
    archiveColumns: can('board.columns.archive'),
    archiveCards: can('board.cards.archive'),
    deleteCards: can('board.cards.delete'),
    settings: can('board.settings'),
    manageMembers: can('board.members.manage'),
    lifecycle: has('board.lifecycle'),
  };
}
