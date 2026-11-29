import { z } from 'zod';
import { CARD_TITLE_MAX } from '../constants';
import { uuid } from './common';

export const CARD_PRIORITIES = ['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;
export type CardPriority = (typeof CARD_PRIORITIES)[number];

/** `POST /columns/:cid/cards`: appended at the end of the column unless `afterCardId` is given. */
export const createCardSchema = z.object({
  title: z.string().trim().min(1).max(CARD_TITLE_MAX),
  afterCardId: uuid.optional(),
});
export type CreateCardInput = z.infer<typeof createCardSchema>;

/** `POST /cards/:id/move`: the server computes the position between the given neighbours. */
export const moveCardSchema = z.object({
  toColumnId: uuid,
  afterCardId: uuid.optional(),
  beforeCardId: uuid.optional(),
  toSwimlaneId: uuid.optional(),
});
export type MoveCardInput = z.infer<typeof moveCardSchema>;

/**
 * A card as the board snapshot lists it. Assignees, labels, checklists, comments, attachments and
 * the blocked flag arrive in later stories; until then they are `[]`, `{done: 0, total: 0}`, `0`
 * and `false`.
 */
export interface CardSummary {
  id: string;
  number: number;
  title: string;
  /** null only when in the backlog (P4). */
  columnId: string | null;
  position: string;
  priority: CardPriority;
  /** ISO timestamp. */
  dueDate: string | null;
  assigneeIds: string[];
  labelIds: string[];
  checklistProgress: { done: number; total: number };
  commentCount: number;
  attachmentCount: number;
  isBlocked: boolean;
}
