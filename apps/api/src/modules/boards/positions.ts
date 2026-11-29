import { ErrorCode, positionBetween } from '@kora/shared';
import { DomainError } from '../../common/errors/domain-error';

interface Positioned {
  id: string;
  position: string;
}

/**
 * Index of the neighbour `id` in `rows` (live rows in position order), or 422
 * `{[field]: ['NOT_FOUND']}` when it is not one of them (unknown, archived, elsewhere, itself).
 */
export function neighbourIndex(rows: readonly Positioned[], id: string, field: string): number {
  const index = rows.findIndex((row) => row.id === id);
  if (index < 0) {
    throw new DomainError(ErrorCode.VALIDATION, 422, { fieldErrors: { [field]: ['NOT_FOUND'] } });
  }
  return index;
}

/** Key between `rows[index]` and `rows[index + 1]`: -1 is the front, `rows.length - 1` the end. */
export function positionAfter(rows: readonly Positioned[], index: number): string {
  return positionBetween(rows[index]?.position ?? null, rows[index + 1]?.position ?? null);
}

/** `position`, or the end when a live row holds it (an archived row's key may have been reused). */
export function freePosition(rows: readonly Positioned[], position: string): string {
  return rows.some((row) => row.position === position)
    ? positionAfter(rows, rows.length - 1)
    : position;
}
