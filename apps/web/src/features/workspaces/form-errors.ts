import { ErrorCode } from '@kora/shared';
import type { TFunction } from 'i18next';
import { ApiError } from '@/lib/api-client';

/** Localized message for a Zod issue type on a workspace name field. */
export function nameError(t: TFunction, type?: string): string {
  return type === 'too_big' ? t('workspace:errors.tooLong') : t('workspace:errors.required');
}

/** Form-level message for a failed workspace request: throttled, or generic for anything else. */
export function workspaceFailure(err: unknown, t: TFunction): string {
  const throttled =
    err instanceof ApiError && (err.status === 429 || err.code === ErrorCode.RATE_LIMITED);
  return throttled ? t('workspace:errors.throttled') : t('workspace:errors.generic');
}

/** True for the 422 the API sends when the typed delete confirmation is not the name. */
export function isConfirmMismatch(err: unknown): boolean {
  const fe = (err as { details?: { fieldErrors?: { confirm?: string[] } } } | null)?.details
    ?.fieldErrors;
  return err instanceof ApiError && fe?.confirm?.includes('CONFIRM_MISMATCH') === true;
}

/** True for a 409 with the given API error code. */
function isConflict(err: unknown, code: ErrorCode): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === code;
}

/** Message for a failed member change or removal; LAST_OWNER has its own text. */
export function memberFailure(err: unknown, t: TFunction): string {
  return isConflict(err, ErrorCode.LAST_OWNER)
    ? t('workspace:errors.lastOwner')
    : workspaceFailure(err, t);
}

/** Message for a failed invite creation; a duplicate has its own text. */
export function inviteFailure(err: unknown, t: TFunction): string {
  return isConflict(err, ErrorCode.CONFLICT)
    ? t('workspace:errors.conflict')
    : workspaceFailure(err, t);
}
