import { z } from 'zod';
import { BOARD_NAME_MAX, COLUMN_NAME_MAX, type LabelColor } from '../constants';
import type { BoardRole, BoardVisibility } from '../permissions';
import type { CardSummary } from './card';
import { uuid } from './common';

const boardName = z.string().trim().min(1).max(BOARD_NAME_MAX);
const columnName = z.string().trim().min(1).max(COLUMN_NAME_MAX);

export const boardVisibilitySchema = z.enum([
  'PRIVATE',
  'WORKSPACE',
] as const satisfies readonly BoardVisibility[]);
export const boardRoleSchema = z.enum([
  'ADMIN',
  'MEMBER',
  'VIEWER',
] as const satisfies readonly BoardRole[]);

export const BOARD_MODES = ['KANBAN', 'SCRUM'] as const;
export type BoardMode = (typeof BOARD_MODES)[number];

export const COLUMN_CATEGORIES = ['TODO', 'IN_PROGRESS', 'DONE'] as const;
export type ColumnCategory = (typeof COLUMN_CATEGORIES)[number];

/** Rejects a patch that changes nothing. */
const nonEmpty = (value: object) => Object.keys(value).length > 0;

/** `template: 'default'` creates To Do / In Progress / Done; `'blank'` creates no columns. */
export const createBoardSchema = z.object({
  name: boardName,
  visibility: boardVisibilitySchema.default('PRIVATE'),
  template: z.enum(['default', 'blank']).default('default'),
});
export type CreateBoardInput = z.infer<typeof createBoardSchema>;

export const updateBoardSchema = z
  .strictObject({ name: boardName.optional(), visibility: boardVisibilitySchema.optional() })
  .refine(nonEmpty, { message: 'Nothing to update' });
export type UpdateBoardInput = z.infer<typeof updateBoardSchema>;

/** `confirm` must equal the board's current name. */
export const deleteBoardSchema = z.object({ confirm: z.string() });
export type DeleteBoardInput = z.infer<typeof deleteBoardSchema>;

/** Appended after the last column unless `afterColumnId` is given. */
export const createColumnSchema = z.object({
  name: columnName,
  afterColumnId: uuid.optional(),
});
export type CreateColumnInput = z.infer<typeof createColumnSchema>;

/**
 * Rename, recategorize and/or reorder. Clients never send a position: a reorder names the new
 * neighbours, `afterColumnId` (null = to the front) and/or `beforeColumnId` (null = to the end),
 * and the server computes the position between them.
 */
export const updateColumnSchema = z
  .strictObject({
    name: columnName.optional(),
    category: z.enum(COLUMN_CATEGORIES).optional(),
    afterColumnId: uuid.nullable().optional(),
    beforeColumnId: uuid.nullable().optional(),
  })
  .refine(nonEmpty, { message: 'Nothing to update' });
export type UpdateColumnInput = z.infer<typeof updateColumnSchema>;

/** `PUT /boards/:bid/members/:uid`. */
export const boardMemberSchema = z.object({ role: boardRoleSchema });
export type BoardMemberInput = z.infer<typeof boardMemberSchema>;

export interface BoardDto {
  id: string;
  workspaceId: string;
  name: string;
  visibility: BoardVisibility;
  mode: BoardMode;
  /** ISO timestamps. */
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ColumnDto {
  id: string;
  name: string;
  position: string;
  category: ColumnCategory;
}

export interface LabelDto {
  id: string;
  name: string;
  color: LabelColor;
}

export interface BoardMemberDto {
  userId: string;
  name: string;
  avatarUrl: string | null;
  role: BoardRole;
  /** Workspace OWNER/ADMIN: board ADMIN on every board without a BoardMember row. */
  implicit: boolean;
}

/** `GET /boards/:bid`: non-archived columns and cards, ordered by `position`. */
export interface BoardSnapshot {
  board: BoardDto;
  columns: ColumnDto[];
  labels: LabelDto[];
  members: BoardMemberDto[];
  cards: CardSummary[];
  /** bigint as a decimal string, e.g. `"1042"`. */
  boardVersion: string;
  /** The caller's effective role on the board (controls which actions the UI offers). */
  myRole: BoardRole;
}

/** A board mutation's response: the result plus the board version the change produced. */
export type WithBoardVersion<T> = T & { boardVersion: string };

export interface ArchivedColumnDto extends ColumnDto {
  /** ISO timestamp. */
  archivedAt: string;
}

export interface ArchivedCardDto extends CardSummary {
  /** ISO timestamp. */
  archivedAt: string;
}

/** `GET /boards/:bid/archive-items`: archived columns and cards, most recently archived first. */
export interface BoardArchiveItems {
  columns: ArchivedColumnDto[];
  cards: ArchivedCardDto[];
}
