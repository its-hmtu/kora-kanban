import type { WorkspaceRole, WorkspaceSummary } from '@kora/shared';
import type { Me } from '@/lib/me';
import { stubApi, type Reply } from '../auth/test-helpers';

export const ME: Me = {
  user: {
    id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    email: 'ada@example.com',
    name: 'Ada Lovelace',
    avatarUrl: null,
    locale: 'en',
    theme: 'system',
    timezone: 'UTC',
    emailVerifiedAt: '2026-01-01T00:00:00.000Z',
    hasPassword: true,
  },
  providers: [],
  workspaces: [],
};

export const workspace = (
  name: string,
  role: WorkspaceRole = 'OWNER',
  slug = name.toLowerCase(),
): WorkspaceSummary => ({ id: `id-${slug}`, name, slug, role });

/**
 * Stubs the API with a mutable workspace list behind `GET /me`; `handler` can answer anything
 * else first. The list is returned so a test can inspect or change it.
 */
export function serveWorkspaces(
  workspaces: WorkspaceSummary[],
  handler: (path: string, init: RequestInit) => Reply | undefined = () => undefined,
) {
  const fetchMock = stubApi((path, init) => {
    const custom = handler(path, init);
    if (custom) return custom;
    if (path === '/me' && (init.method ?? 'GET') === 'GET') {
      return { status: 200, body: { ...ME, workspaces } };
    }
    // The workspace home lists boards: none unless a test says otherwise.
    if (/^\/workspaces\/[^/]+\/boards$/.test(path) && (init.method ?? 'GET') === 'GET') {
      return { status: 200, body: [] };
    }
    return undefined;
  });
  return { fetchMock, workspaces };
}

export const callsTo = (f: ReturnType<typeof stubApi>, method: string, suffix: string) =>
  f.mock.calls.filter(([u, i]) => String(u).endsWith(suffix) && (i?.method ?? 'GET') === method);
