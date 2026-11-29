import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetApiClientForTests } from '@/lib/api-client';
import { meQueryKey, type Me } from '@/lib/me';
import { createQueryClient } from '@/lib/query-client';
import {
  useAcceptInvitation,
  useCreateInvitation,
  useCreateWorkspace,
  useDeleteWorkspace,
  useInvitations,
  useMembers,
  useRemoveMember,
  useRenameWorkspace,
  useRevokeInvitation,
  useUpdateMemberRole,
  useWorkspace,
  useWorkspaces,
} from './api';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() }, Toaster: () => null }));

const WID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const UID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const summary = { id: WID, name: 'Acme', slug: 'acme', role: 'OWNER' as const };
const me: Me = {
  user: {
    id: UID,
    email: 'ada@example.com',
    name: 'Ada',
    avatarUrl: null,
    locale: 'en',
    theme: 'system',
    timezone: 'UTC',
    emailVerifiedAt: null,
    hasPassword: true,
  },
  providers: [],
  workspaces: [summary],
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let fetchMock: ReturnType<typeof vi.fn>;
let client: QueryClient;

function stub(routes: Record<string, () => Response>) {
  fetchMock = vi.fn((url: string, init: RequestInit = {}) => {
    const path = new URL(url, 'http://localhost').pathname.replace('/api/v1', '');
    if (path === '/auth/csrf') return Promise.resolve(json({ csrfToken: 'tok' }));
    const route = routes[`${init.method ?? 'GET'} ${path}`];
    if (!route) throw new Error(`unexpected request ${init.method ?? 'GET'} ${path}`);
    return Promise.resolve(route());
  });
  vi.stubGlobal('fetch', fetchMock);
}
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const hit = (method: string, path: string) =>
  fetchMock.mock.calls.filter(
    ([u, i]) => String(u) === `/api/v1${path}` && (i?.method ?? 'GET') === method,
  );

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  __resetApiClientForTests();
});
afterEach(() => vi.unstubAllGlobals());

describe('workspace queries', () => {
  it('loads each resource under its own key', async () => {
    stub({
      'GET /workspaces': () => json([summary]),
      [`GET /workspaces/${WID}`]: () => json({ ...summary, createdAt: 'x', memberCount: 1 }),
      [`GET /workspaces/${WID}/members`]: () => json([]),
      [`GET /workspaces/${WID}/invitations`]: () => json([]),
    });
    const { result } = renderHook(
      () => ({
        list: useWorkspaces(),
        one: useWorkspace(WID),
        members: useMembers(WID),
        invitations: useInvitations(WID),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.invitations.isSuccess).toBe(true));
    expect(result.current.list.data).toEqual([summary]);
    expect(result.current.one.data?.memberCount).toBe(1);
    expect(client.getQueryData(['workspaces'])).toEqual([summary]);
    expect(client.getQueryData(['workspace', WID, 'members'])).toEqual([]);
    expect(client.getQueryData(['workspace', WID, 'invitations'])).toEqual([]);
  });
});

describe('workspace mutations', () => {
  it('create posts the name, refreshes the lists and the profile, and resolves the detail', async () => {
    stub({
      'POST /workspaces': () => json({ ...summary, createdAt: 'x', memberCount: 1 }, 201),
      'GET /me': () => json({ ...me, workspaces: [summary] }),
    });
    client.setQueryData(meQueryKey, { ...me, workspaces: [] });
    client.setQueryData(['workspaces'], []);
    const { result } = renderHook(() => useCreateWorkspace(), { wrapper });
    let created: { slug: string } | undefined;
    await act(async () => {
      created = await result.current.mutateAsync({ name: 'Acme' });
    });
    expect(created?.slug).toBe('acme');
    expect(JSON.parse(String(hit('POST', '/workspaces')[0]?.[1]?.body))).toEqual({ name: 'Acme' });
    expect(client.getQueryState(['workspaces'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(meQueryKey)?.isInvalidated).toBe(true);
  });

  it('rename patches the name and invalidates the workspace, the list and the profile', async () => {
    stub({
      [`PATCH /workspaces/${WID}`]: () =>
        json({ ...summary, name: 'B', createdAt: 'x', memberCount: 1 }),
    });
    for (const key of [['workspaces'], ['workspace', WID], meQueryKey])
      client.setQueryData(key, {});
    const { result } = renderHook(() => useRenameWorkspace(WID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ name: 'B' });
    });
    expect(client.getQueryState(['workspaces'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['workspace', WID])?.isInvalidated).toBe(true);
    expect(client.getQueryState(meQueryKey)?.isInvalidated).toBe(true);
  });

  it('delete sends the confirmation, drops the workspace from the profile and its cached data', async () => {
    stub({ [`DELETE /workspaces/${WID}`]: () => new Response(null, { status: 204 }) });
    client.setQueryData(meQueryKey, me);
    client.setQueryData(['workspace', WID, 'members'], []);
    const { result } = renderHook(() => useDeleteWorkspace(WID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ confirm: 'Acme' });
    });
    expect(JSON.parse(String(hit('DELETE', `/workspaces/${WID}`)[0]?.[1]?.body))).toEqual({
      confirm: 'Acme',
    });
    expect((client.getQueryData(meQueryKey) as Me).workspaces).toEqual([]);
    expect(client.getQueryData(['workspace', WID, 'members'])).toBeUndefined();
    expect(client.getQueryState(['workspaces'])).toBeUndefined();
  });

  it('member role change and removal refresh the member list (and the profile for removals)', async () => {
    stub({
      [`PATCH /workspaces/${WID}/members/${UID}`]: () => json({}),
      [`DELETE /workspaces/${WID}/members/${UID}`]: () => new Response(null, { status: 204 }),
    });
    for (const key of [['workspace', WID, 'members'], ['workspace', WID], meQueryKey]) {
      client.setQueryData(key, {});
    }
    const role = renderHook(() => useUpdateMemberRole(WID), { wrapper });
    await act(async () => {
      await role.result.current.mutateAsync({ userId: UID, role: 'ADMIN' });
    });
    expect(
      JSON.parse(String(hit('PATCH', `/workspaces/${WID}/members/${UID}`)[0]?.[1]?.body)),
    ).toEqual({
      role: 'ADMIN',
    });
    expect(client.getQueryState(['workspace', WID, 'members'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(meQueryKey)?.isInvalidated).toBe(true);

    client.setQueryData(['workspace', WID, 'members'], {});
    const remove = renderHook(() => useRemoveMember(WID), { wrapper });
    await act(async () => {
      await remove.result.current.mutateAsync(UID);
    });
    expect(hit('DELETE', `/workspaces/${WID}/members/${UID}`)).toHaveLength(1);
    expect(client.getQueryState(['workspace', WID, 'members'])?.isInvalidated).toBe(true);
  });

  it('create/revoke invitation refresh the invitation list; create resolves invitation and url', async () => {
    const body = { invitation: { id: 'i1' }, url: 'http://x/invite/t' };
    stub({
      [`POST /workspaces/${WID}/invitations`]: () => json(body, 201),
      [`DELETE /workspaces/${WID}/invitations/i1`]: () => new Response(null, { status: 204 }),
    });
    client.setQueryData(['workspace', WID, 'invitations'], []);
    const create = renderHook(() => useCreateInvitation(WID), { wrapper });
    let out: unknown;
    await act(async () => {
      out = await create.result.current.mutateAsync({ role: 'MEMBER' });
    });
    expect(out).toEqual(body);
    expect(client.getQueryState(['workspace', WID, 'invitations'])?.isInvalidated).toBe(true);

    client.setQueryData(['workspace', WID, 'invitations'], []);
    const revoke = renderHook(() => useRevokeInvitation(WID), { wrapper });
    await act(async () => {
      await revoke.result.current.mutateAsync('i1');
    });
    expect(client.getQueryState(['workspace', WID, 'invitations'])?.isInvalidated).toBe(true);
  });

  it('accept resolves the result (workspace, alreadyMember, role) and refreshes the profile and workspace list', async () => {
    const reply = { workspace: summary, alreadyMember: false, role: summary.role };
    stub({ 'POST /invitations/tok/accept': () => json(reply) });
    client.setQueryData(meQueryKey, me);
    client.setQueryData(['workspaces'], []);
    const { result } = renderHook(() => useAcceptInvitation(), { wrapper });
    let out: unknown;
    await act(async () => {
      out = await result.current.mutateAsync('tok');
    });
    expect(out).toEqual(reply);
    expect(client.getQueryState(meQueryKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(['workspaces'])?.isInvalidated).toBe(true);
  });

  it('keeps mutation errors inline (no global toast)', async () => {
    client = createQueryClient();
    vi.mocked(toast.error).mockClear();
    stub({
      'POST /workspaces': () => json({ error: { code: 'INTERNAL', message: 'x' } }, 500),
      [`PATCH /workspaces/${WID}`]: () => json({ error: { code: 'INTERNAL', message: 'x' } }, 500),
      [`DELETE /workspaces/${WID}`]: () => json({ error: { code: 'INTERNAL', message: 'x' } }, 500),
      'POST /invitations/tok/accept': () =>
        json({ error: { code: 'INTERNAL', message: 'x' } }, 500),
    });
    const { result } = renderHook(
      () => ({
        create: useCreateWorkspace(),
        rename: useRenameWorkspace(WID),
        remove: useDeleteWorkspace(WID),
        accept: useAcceptInvitation(),
      }),
      { wrapper },
    );
    await act(async () => {
      await Promise.allSettled([
        result.current.create.mutateAsync({ name: 'A' }),
        result.current.rename.mutateAsync({ name: 'A' }),
        result.current.remove.mutateAsync({ confirm: 'A' }),
        result.current.accept.mutateAsync('tok'),
      ]);
    });
    expect(toast.error).not.toHaveBeenCalled();
  });
});
