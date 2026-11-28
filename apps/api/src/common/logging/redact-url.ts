/**
 * `/invitations/:token` (public preview and accept) carries a bearer token in the path; never log
 * it. Workspace-scoped `/workspaces/:wid/invitations/:iid` ids are not secret and stay readable.
 */
const INVITATION_TOKEN = /(?<!\/workspaces\/[^/]+)(\/invitations\/)[^/?#]+/g;

/** The URL with secret path segments replaced by `[REDACTED]`, for logs. */
export function redactUrl(url: string): string {
  return url.replace(INVITATION_TOKEN, '$1[REDACTED]');
}
