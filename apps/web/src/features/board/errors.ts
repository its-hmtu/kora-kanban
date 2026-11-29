import { ErrorCode } from '@kora/shared';
import type { TFunction } from 'i18next';
import { workspaceFailure } from '@/features/workspaces/form-errors';
import { ApiError } from '@/lib/api-client';

/** Message for a refused board change: the archived-board 409 has its own text. */
export function boardFailure(err: unknown, t: TFunction): string {
  const reason = (err as { details?: { reason?: unknown } } | null)?.details?.reason;
  if (err instanceof ApiError && err.code === ErrorCode.CONFLICT && reason === 'BOARD_ARCHIVED') {
    return t('board:errors.archived');
  }
  return workspaceFailure(err, t);
}
