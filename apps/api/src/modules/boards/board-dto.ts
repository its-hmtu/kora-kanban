import type {
  ArchivedCardDto,
  ArchivedColumnDto,
  BoardDto,
  CardSummary,
  ColumnDto,
  LabelDto,
  WithBoardVersion,
} from '@kora/shared';
import type { Response } from 'express';
import type { Board, Card, Column, Label } from '../../generated/prisma/client';
import type { BoardTxResult } from './board-tx.service';

export const toBoardDto = (board: Board): BoardDto => ({
  id: board.id,
  workspaceId: board.workspaceId,
  name: board.name,
  visibility: board.visibility,
  mode: board.mode,
  archivedAt: board.archivedAt?.toISOString() ?? null,
  createdAt: board.createdAt.toISOString(),
  updatedAt: board.updatedAt.toISOString(),
});

export const toColumnDto = (column: Column): ColumnDto => ({
  id: column.id,
  name: column.name,
  position: column.position,
  category: column.category,
});

export const toArchivedColumnDto = (column: Column & { archivedAt: Date }): ArchivedColumnDto => ({
  ...toColumnDto(column),
  archivedAt: column.archivedAt.toISOString(),
});

export const toLabelDto = (label: Label): LabelDto => ({
  id: label.id,
  name: label.name,
  color: label.color,
});

/**
 * Assignees, labels, checklists, comments, attachments and the blocked flag arrive in later
 * stories; until then they are `[]`, `{done: 0, total: 0}`, `0` and `false`.
 */
export const toCardSummary = (card: Card): CardSummary => ({
  id: card.id,
  number: card.number,
  title: card.title,
  columnId: card.columnId,
  position: card.position,
  priority: card.priority,
  dueDate: card.dueDate?.toISOString() ?? null,
  assigneeIds: [],
  labelIds: [],
  checklistProgress: { done: 0, total: 0 },
  commentCount: 0,
  attachmentCount: 0,
  isBlocked: false,
});

export const toArchivedCardDto = (card: Card & { archivedAt: Date }): ArchivedCardDto => ({
  ...toCardSummary(card),
  archivedAt: card.archivedAt.toISOString(),
});

/**
 * Fractional-index keys compare by code unit (research B5), not by the database collation, which
 * orders mixed-case keys differently. Ties (never expected) fall back to the id.
 */
export const byPosition = <T extends { id: string; position: string }>(a: T, b: T) =>
  a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : 1;

/**
 * The response of a board mutation: the stored status (so a replay answers the same way) and the
 * result plus the board version it produced.
 */
export function respond<T extends object>(
  res: Response,
  { result, boardVersion, status }: BoardTxResult<T>,
): WithBoardVersion<T> {
  res.status(status);
  return { ...result, boardVersion };
}
