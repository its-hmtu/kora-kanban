/**
 * Bearer tokens in paths that must never be logged:
 * - `/invitations/:token` (public preview and accept). Workspace-scoped
 *   `/workspaces/:wid/invitations/:iid` ids are not secret and stay readable.
 * - `/invite/:token`, the web invite page, which browsers send as `Referer` on its API calls.
 * Case-insensitive, like Express routing.
 */
const INVITATION_TOKEN = /(?<!\/workspaces\/[^/]+)(\/(?:invitations|invite)\/)[^/?#]+/gi;

/** The URL with secret path segments replaced by `[REDACTED]`, for logs. */
export function redactUrl(url: string): string {
  return url.replace(INVITATION_TOKEN, '$1[REDACTED]');
}
