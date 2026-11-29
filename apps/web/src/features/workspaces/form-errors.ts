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
