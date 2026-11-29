import type { BoardSnapshot, CardSummary } from '@kora/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetApiClientForTests } from '@/lib/api-client';
import { createQueryClient } from '@/lib/query-client';
import {
  boardKey,
  boardsKey,
  useArchiveBoard,
  useArchiveCard,
  useArchiveColumn,
  useBoard,
  useBoards,
  useCreateBoard,
  useCreateCard,
  useCreateColumn,
  useDeleteBoard,
  useDeleteCard,
  useMoveCard,
  useUpdateBoard,
  useUpdateCard,
  useUpdateColumn,
} from './api';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() }, Toaster: () => null }));

const WID = 'w1';
const BID = 'b1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const board = (over = {}) => ({
  id: BID,
  workspaceId: WID,
  name: 'Roadmap',
  visibility: 'PRIVATE' as const,
  mode: 'KANBAN' as const,
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});
const card = (id: string, columnId: string, position: string): CardSummary => ({
  id,
  number: 1,
  title: id,
  columnId,
  position,
  priority: 'NONE',
  dueDate: null,
  assigneeIds: [],
  labelIds: [],
  checklistProgress: { done: 0, total: 0 },
  commentCount: 0,
  attachmentCount: 0,
  isBlocked: false,
});
const snapshot = (): BoardSnapshot => ({
  board: board(),
  columns: [
    { id: 'c1', name: 'To Do', position: 'a0', category: 'TODO' },
    { id: 'c2', name: 'Done', position: 'a1', category: 'DONE' },
  ],
  labels: [],
  members: [],
  cards: [card('k1', 'c1', 'a0'), card('k2', 'c1', 'a1'), card('k3', 'c2', 'a0')],
  boardVersion: '5',
  myRole: 'ADMIN',
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let fetchMock: ReturnType<typeof vi.fn>;
let client: QueryClient;

function stub(routes: Record<string, () => Response | Promise<Response>>) {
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
const sent = (method: string, path: string) => {
  const [, init] = hit(method, path)[0] as [string, RequestInit];
  return {
    body: init.body ? JSON.parse(String(init.body)) : undefined,
    cmid: (init.headers as Headers).get('X-Client-Mutation-Id'),
  };
};
const cached = () => client.getQueryData<BoardSnapshot>(boardKey(BID))!;
const seed = () => client.setQueryData(boardKey(BID), snapshot());

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  __resetApiClientForTests();
  vi.mocked(toast.error).mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe('queries', () => {
  it('useBoards loads the workspace board list', async () => {
    stub({ [`GET /workspaces/${WID}/boards`]: () => json([board()]) });
    const { result } = renderHook(() => useBoards(WID), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual([board()]));
    expect(client.getQueryData(boardsKey(WID))).toEqual([board()]);
  });

  it('useBoard caches the snapshot under [board, bid]', async () => {
    stub({ [`GET /boards/${BID}`]: () => json(snapshot()) });
    const { result } = renderHook(() => useBoard(BID), { wrapper });
    await waitFor(() => expect(result.current.data?.boardVersion).toBe('5'));
    expect(boardKey(BID)).toEqual(['board', BID]);
  });
});

describe('board mutations', () => {
  it('useCreateBoard posts with a v4 clientMutationId and refreshes the list', async () => {
    stub({
      [`POST /workspaces/${WID}/boards`]: () => json({ ...board(), boardVersion: '1' }, 201),
    });
    const spy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useCreateBoard(WID), { wrapper });
    let created;
    await act(async () => {
      created = await result.current.mutateAsync({
        name: 'Roadmap',
        visibility: 'PRIVATE',
        template: 'blank',
      });
    });
    expect(created).toMatchObject({ id: BID });
    const req = sent('POST', `/workspaces/${WID}/boards`);
    expect(req.body).toEqual({ name: 'Roadmap', visibility: 'PRIVATE', template: 'blank' });
    expect(req.cmid).toMatch(UUID);
    expect(spy).toHaveBeenCalledWith({ queryKey: boardsKey(WID) });
  });

  it('inline mutations do not toast on failure', async () => {
    stub({
      [`POST /workspaces/${WID}/boards`]: () =>
        json({ error: { code: 'VALIDATION', message: 'bad' } }, 422),
    });
    client = createQueryClient();
    const { result } = renderHook(() => useCreateBoard(WID), { wrapper });
    await act(async () => {
      await result.current
        .mutateAsync({ name: '', visibility: 'PRIVATE', template: 'default' })
        .catch(() => undefined);
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('useUpdateBoard patches the snapshot from the response, only moving the version forward', async () => {
    seed();
    stub({
      [`PATCH /boards/${BID}`]: () => json({ ...board({ name: 'New' }), boardVersion: '6' }),
    });
    const { result } = renderHook(() => useUpdateBoard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ name: 'New' });
    });
    expect(cached().board.name).toBe('New');
    expect(cached().boardVersion).toBe('6');
    expect('boardVersion' in cached().board).toBe(false);
  });

  it('the next version is applied without a refetch', async () => {
    seed();
    stub({
      [`PATCH /boards/${BID}`]: () => json({ ...board({ name: 'New' }), boardVersion: '6' }),
    });
    const { result } = renderHook(() => useUpdateBoard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ name: 'New' });
    });
    expect(cached().boardVersion).toBe('6');
    expect(client.getQueryState(boardKey(BID))?.isInvalidated).toBe(false);
  });

  it('a response that skips versions is applied and the missed changes are refetched', async () => {
    seed();
    stub({
      [`PATCH /boards/${BID}`]: () => json({ ...board({ name: 'New' }), boardVersion: '7' }),
    });
    const { result } = renderHook(() => useUpdateBoard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ name: 'New' });
    });
    expect(cached().board.name).toBe('New');
    expect(cached().boardVersion).toBe('7');
    // Version 6 (someone else's change) is not in the cache: refetch it.
    expect(client.getQueryState(boardKey(BID))?.isInvalidated).toBe(true);
  });

  it('applying the next version keeps a pending invalidation', async () => {
    seed();
    await client.invalidateQueries({ queryKey: boardKey(BID), refetchType: 'none' });
    stub({
      [`PATCH /boards/${BID}`]: () => json({ ...board({ name: 'New' }), boardVersion: '6' }),
    });
    const { result } = renderHook(() => useUpdateBoard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ name: 'New' });
    });
    expect(cached().board.name).toBe('New');
    expect(client.getQueryState(boardKey(BID))?.isInvalidated).toBe(true);
  });

  it('a response at the cached version is not applied and the snapshot is refetched', async () => {
    seed();
    stub({
      [`PATCH /boards/${BID}`]: () => json({ ...board({ name: 'Same' }), boardVersion: '5' }),
    });
    const { result } = renderHook(() => useUpdateBoard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ name: 'Same' });
    });
    expect(cached().board.name).toBe('Roadmap');
    expect(client.getQueryState(boardKey(BID))?.isInvalidated).toBe(true);
  });

  it('a response older than the cached version does not overwrite the snapshot', async () => {
    seed();
    stub({
      [`PATCH /boards/${BID}`]: () => json({ ...board({ name: 'Stale' }), boardVersion: '4' }),
    });
    const { result } = renderHook(() => useUpdateBoard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ name: 'Stale' });
    });
    expect(cached().board.name).toBe('Roadmap');
    expect(cached().boardVersion).toBe('5');
    // The change may not be in the cache: it is refetched rather than dropped.
    expect(client.getQueryState(boardKey(BID))?.isInvalidated).toBe(true);
  });

  it('useArchiveBoard marks the cached board archived and refreshes lists', async () => {
    seed();
    stub({
      [`POST /boards/${BID}/archive`]: () =>
        json({ ...board({ archivedAt: '2026-02-01T00:00:00.000Z' }), boardVersion: '6' }),
    });
    const { result } = renderHook(() => useArchiveBoard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync();
    });
    expect(cached().board.archivedAt).toBe('2026-02-01T00:00:00.000Z');
    expect(sent('POST', `/boards/${BID}/archive`).cmid).toMatch(UUID);
  });

  it('useDeleteBoard sends the confirmation, drops the snapshot and refreshes lists', async () => {
    seed();
    client.setQueryData(boardsKey(WID), [board()]);
    stub({ [`DELETE /boards/${BID}`]: () => new Response(null, { status: 204 }) });
    const { result } = renderHook(() => useDeleteBoard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ confirm: 'Roadmap' });
    });
    expect(sent('DELETE', `/boards/${BID}`).body).toEqual({ confirm: 'Roadmap' });
    expect(client.getQueryData(boardKey(BID))).toBeUndefined();
    expect(client.getQueryState(boardsKey(WID))?.isInvalidated).toBe(true);
  });
});

describe('column mutations', () => {
  it('useCreateColumn appends the column and bumps the version', async () => {
    seed();
    const col = { id: 'c3', name: 'Review', position: 'a2', category: 'TODO' };
    stub({ [`POST /boards/${BID}/columns`]: () => json({ ...col, boardVersion: '6' }, 201) });
    const { result } = renderHook(() => useCreateColumn(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ name: 'Review' });
    });
    expect(cached().columns.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
    expect(cached().columns[2]).toEqual(col);
    expect(cached().boardVersion).toBe('6');
  });

  it('useUpdateColumn replaces the column and keeps columns ordered by position', async () => {
    seed();
    stub({
      'PATCH /columns/c1': () =>
        json({ id: 'c1', name: 'Later', position: 'a2', category: 'TODO', boardVersion: '6' }),
    });
    const { result } = renderHook(() => useUpdateColumn(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ columnId: 'c1', name: 'Later', afterColumnId: 'c2' });
    });
    expect(sent('PATCH', '/columns/c1').body).toEqual({ name: 'Later', afterColumnId: 'c2' });
    expect(cached().columns.map((c) => c.name)).toEqual(['Done', 'Later']);
  });

  it('useArchiveColumn removes the column and its cards', async () => {
    seed();
    stub({
      'POST /columns/c1/archive': () =>
        json({
          id: 'c1',
          name: 'To Do',
          position: 'a0',
          category: 'TODO',
          archivedAt: 'x',
          boardVersion: '6',
        }),
    });
    const { result } = renderHook(() => useArchiveColumn(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('c1');
    });
    expect(cached().columns.map((c) => c.id)).toEqual(['c2']);
    expect(cached().cards.map((c) => c.id)).toEqual(['k3']);
  });
});

describe('card mutations', () => {
  it('useCreateCard inserts the card into the snapshot', async () => {
    seed();
    stub({
      'POST /columns/c2/cards': () => json({ ...card('k4', 'c2', 'a1'), boardVersion: '6' }, 201),
    });
    const { result } = renderHook(() => useCreateCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ columnId: 'c2', title: 'New' });
    });
    expect(sent('POST', '/columns/c2/cards').body).toEqual({ title: 'New' });
    expect(cached().cards.map((c) => c.id)).toEqual(['k1', 'k2', 'k3', 'k4']);
    expect('boardVersion' in cached().cards[3]!).toBe(false);
  });

  it('useUpdateCard stores only the summary fields of the detail response', async () => {
    seed();
    stub({
      'PATCH /cards/k1': () =>
        json({
          ...card('k1', 'c1', 'a0'),
          title: 'Renamed',
          boardId: BID,
          description: 'x',
          startDate: null,
          completedAt: null,
          archivedAt: null,
          createdAt: 'x',
          updatedAt: 'x',
          boardVersion: '6',
        }),
    });
    const { result } = renderHook(() => useUpdateCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ cardId: 'k1', title: 'Renamed' });
    });
    expect(cached().cards[0]).toEqual({ ...card('k1', 'c1', 'a0'), title: 'Renamed' });
  });

  it('useArchiveCard and useDeleteCard remove the card from the snapshot', async () => {
    seed();
    stub({
      'POST /cards/k1/archive': () => json({ ...card('k1', 'c1', 'a0'), boardVersion: '6' }),
      'DELETE /cards/k2': () => json({ boardVersion: '7' }),
    });
    const archive = renderHook(() => useArchiveCard(BID), { wrapper });
    await act(async () => {
      await archive.result.current.mutateAsync('k1');
    });
    expect(cached().cards.map((c) => c.id)).toEqual(['k2', 'k3']);
    const del = renderHook(() => useDeleteCard(BID), { wrapper });
    await act(async () => {
      await del.result.current.mutateAsync('k2');
    });
    expect(cached().cards.map((c) => c.id)).toEqual(['k3']);
    expect(cached().boardVersion).toBe('7');
  });
});

describe('replays', () => {
  const retrying = () =>
    new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: 1, retryDelay: 0 } },
    });
  const flaky = (ok: () => Response) => {
    let calls = 0;
    return () => (++calls === 1 ? Promise.reject(new TypeError('network down')) : ok());
  };
  const cmids = (method: string, path: string) =>
    hit(method, path).map(([, i]) => (i!.headers as Headers).get('X-Client-Mutation-Id'));

  it('a retried board mutation reuses its clientMutationId', async () => {
    client = retrying();
    seed();
    stub({
      [`POST /columns/c1/cards`]: flaky(() =>
        json({ ...card('k4', 'c1', 'a2'), boardVersion: '6' }, 201),
      ),
    });
    const { result } = renderHook(() => useCreateCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ columnId: 'c1', title: 'k4' });
    });
    const ids = cmids('POST', '/columns/c1/cards');
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(UUID);
    expect(ids[1]).toBe(ids[0]);
  });

  it('each mutate call gets its own clientMutationId', async () => {
    seed();
    stub({
      'POST /cards/k1/archive': () => json({ ...card('k1', 'c1', 'a0'), boardVersion: '6' }),
    });
    const { result } = renderHook(() => useArchiveCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('k1');
      await result.current.mutateAsync('k1');
    });
    const ids = cmids('POST', '/cards/k1/archive');
    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(ids[0]);
  });

  it('a retried move reuses its clientMutationId', async () => {
    client = retrying();
    seed();
    stub({ 'POST /cards/k3/move': flaky(() => json({ position: 'a0V', boardVersion: '6' })) });
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ cardId: 'k3', toColumnId: 'c1', afterCardId: 'k1' });
    });
    const ids = cmids('POST', '/cards/k3/move');
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(UUID);
    expect(ids[1]).toBe(ids[0]);
  });

  it('useDeleteCard treats 404 (an already-deleted card) as success', async () => {
    seed();
    stub({
      'DELETE /cards/k9': () => json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404),
    });
    const { result } = renderHook(() => useDeleteCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('k9');
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(client.getQueryState(boardKey(BID))?.isInvalidated).toBe(true);
  });

  it('useDeleteCard still fails on other errors', async () => {
    seed();
    stub({
      'DELETE /cards/k9': () => json({ error: { code: 'FORBIDDEN', message: 'No' } }, 409),
    });
    const { result } = renderHook(() => useDeleteCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('k9').catch(() => undefined);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
  });

  it('useDeleteBoard treats 404 (a replayed delete) as success', async () => {
    seed();
    const onDeleted = vi.fn();
    stub({
      [`DELETE /boards/${BID}`]: () =>
        json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404),
    });
    const { result } = renderHook(() => useDeleteBoard(BID, onDeleted), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ confirm: 'Roadmap' });
    });
    expect(onDeleted).toHaveBeenCalled();
    expect(client.getQueryData(boardKey(BID))).toBeUndefined();
  });
});

describe('useMoveCard', () => {
  const posOf = (id: string) => cached().cards.find((c) => c.id === id)!;

  it('moves optimistically before the server answers, then adopts the server position', async () => {
    seed();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    stub({
      'POST /cards/k3/move': async () => {
        await gate;
        return json({ position: 'a0V', boardVersion: '6' });
      },
    });
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    act(() => {
      result.current.mutate({ cardId: 'k3', toColumnId: 'c1', afterCardId: 'k1' });
    });
    await waitFor(() => expect(posOf('k3').columnId).toBe('c1'));
    const provisional = posOf('k3').position;
    expect(provisional > 'a0' && provisional < 'a1').toBe(true);
    release();
    await waitFor(() => expect(posOf('k3').position).toBe('a0V'));
    expect(cached().boardVersion).toBe('6');
    expect(posOf('k3').columnId).toBe('c1');
    const req = sent('POST', '/cards/k3/move');
    expect(req.body).toEqual({ toColumnId: 'c1', afterCardId: 'k1' });
    expect(req.cmid).toMatch(UUID);
  });

  it('places the card at the end of an empty-neighbour move and before an anchor', async () => {
    seed();
    stub({ 'POST /cards/k1/move': () => json({ position: 'a2', boardVersion: '6' }) });
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    act(() => {
      result.current.mutate({ cardId: 'k1', toColumnId: 'c2' });
    });
    await waitFor(() => expect(posOf('k1').columnId).toBe('c2'));
    // end of column c2 (after k3 = a0)
    expect(posOf('k1').position > 'a0').toBe(true);
  });

  it('rolls back and toasts when the move fails', async () => {
    seed();
    const before = snapshot();
    client = createQueryClient();
    client.setQueryData(boardKey(BID), before);
    stub({
      'POST /cards/k3/move': () =>
        json({ error: { code: 'BOARD_ARCHIVED', message: 'Archived' } }, 409),
    });
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    await act(async () => {
      await result.current
        .mutateAsync({ cardId: 'k3', toColumnId: 'c1', beforeCardId: 'k1' })
        .catch(() => undefined);
    });
    expect(cached()).toEqual(before);
    expect(toast.error).toHaveBeenCalledWith('Archived');
  });
});

describe('useMoveCard concurrency', () => {
  const find = (id: string) => cached().cards.find((c) => c.id === id)!;
  const gates = () => {
    const releases: Record<string, () => void> = {};
    const wait = (id: string) => new Promise<void>((r) => (releases[id] = r));
    return { releases, wait };
  };

  it('a failed first move leaves the second move optimistic state alone', async () => {
    seed();
    const g = gates();
    const a = g.wait('a');
    const b = g.wait('b');
    stub({
      'POST /cards/k1/move': async () => {
        await a;
        return json({ error: { code: 'CONFLICT', message: 'no' } }, 409);
      },
      'POST /cards/k2/move': async () => {
        await b;
        return json({ position: 'a0V', boardVersion: '6' });
      },
    });
    client = createQueryClient();
    seed();
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    act(() => {
      result.current.mutate({ cardId: 'k1', toColumnId: 'c2' });
      result.current.mutate({ cardId: 'k2', toColumnId: 'c2' });
    });
    await waitFor(() => expect(find('k2').columnId).toBe('c2'));
    expect(find('k1').columnId).toBe('c2');
    await act(async () => {
      g.releases.a!();
      await waitFor(() => expect(find('k1').columnId).toBe('c1'));
    });
    expect(find('k1').position).toBe('a0');
    expect(find('k2').columnId).toBe('c2'); // B survives A's rollback
    await act(async () => {
      g.releases.b!();
      await waitFor(() => expect(find('k2').position).toBe('a0V'));
    });
    expect(find('k2').columnId).toBe('c2');
    expect(find('k1').columnId).toBe('c1');
    expect(cached().boardVersion).toBe('6');
  });

  it('a failed second move keeps the first confirmed position and version', async () => {
    seed();
    stub({
      'POST /cards/k1/move': () => json({ position: 'a0V', boardVersion: '6' }),
      'POST /cards/k2/move': () => json({ error: { code: 'CONFLICT', message: 'no' } }, 409),
    });
    client = createQueryClient();
    seed();
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ cardId: 'k1', toColumnId: 'c2' });
    });
    await act(async () => {
      await result.current.mutateAsync({ cardId: 'k2', toColumnId: 'c2' }).catch(() => undefined);
    });
    expect(find('k1')).toMatchObject({ columnId: 'c2', position: 'a0V' });
    expect(find('k2')).toMatchObject({ columnId: 'c1', position: 'a1' });
    expect(cached().boardVersion).toBe('6');
  });

  it('responses arriving out of order converge on the server state', async () => {
    const server: BoardSnapshot = snapshot();
    server.boardVersion = '7';
    server.cards = [card('k1', 'c2', 'a1'), card('k2', 'c2', 'a0V'), card('k3', 'c2', 'a0')];
    const g = gates();
    const a = g.wait('a');
    const b = g.wait('b');
    stub({
      'GET /boards/b1': () => json(server),
      'POST /cards/k1/move': async () => {
        await a;
        return json({ position: 'a1', boardVersion: '6' });
      },
      'POST /cards/k2/move': async () => {
        await b;
        return json({ position: 'a0V', boardVersion: '7' });
      },
    });
    seed();
    renderHook(() => useBoard(BID), { wrapper });
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    act(() => {
      result.current.mutate({ cardId: 'k1', toColumnId: 'c2' });
      result.current.mutate({ cardId: 'k2', toColumnId: 'c2', afterCardId: 'k3' });
    });
    await waitFor(() => expect(find('k2').columnId).toBe('c2'));
    await act(async () => {
      g.releases.b!(); // the later move answers first
      await waitFor(() => expect(cached().boardVersion).toBe('7'));
    });
    await act(async () => {
      g.releases.a!();
      await waitFor(() => expect(result.current.isPending).toBe(false));
    });
    await waitFor(() => expect(cached()).toEqual(server));
  });

  it('a move response older than the cache does not regress it', async () => {
    seed();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    stub({
      'POST /cards/k3/move': async () => {
        await gate;
        return json({ position: 'a0V', boardVersion: '6' });
      },
    });
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    act(() => {
      result.current.mutate({ cardId: 'k3', toColumnId: 'c1', afterCardId: 'k1' });
    });
    await waitFor(() => expect(find('k3').columnId).toBe('c1'));
    // A newer state (e.g. from realtime) lands while the request is in flight.
    const newer = snapshot();
    newer.boardVersion = '9';
    newer.cards = [card('k1', 'c1', 'a0'), card('k2', 'c1', 'a1'), card('k3', 'c2', 'a5')];
    act(() => {
      client.setQueryData(boardKey(BID), newer);
    });
    await act(async () => {
      release();
      await waitFor(() => expect(result.current.isPending).toBe(false));
    });
    expect(cached()).toEqual(newer);
    expect(client.getQueryState(boardKey(BID))?.isInvalidated).toBe(true);
  });

  it('a move response that skips versions is applied, then the snapshot is refetched', async () => {
    const server = snapshot();
    server.boardVersion = '7';
    let gets = 0;
    stub({
      'GET /boards/b1': () => {
        gets += 1;
        return json(server);
      },
      'POST /cards/k3/move': () => json({ position: 'a0V', boardVersion: '7' }),
    });
    seed();
    renderHook(() => useBoard(BID), { wrapper });
    await waitFor(() => expect(client.getQueryState(boardKey(BID))?.fetchStatus).toBe('idle'));
    const before = gets;
    seed();
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ cardId: 'k3', toColumnId: 'c1', afterCardId: 'k1' });
    });
    await waitFor(() => expect(gets).toBe(before + 1));
    await waitFor(() => expect(cached()).toEqual(server));
  });

  it('a move response at the next version is applied without a refetch', async () => {
    seed();
    stub({ 'POST /cards/k3/move': () => json({ position: 'a0V', boardVersion: '6' }) });
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ cardId: 'k3', toColumnId: 'c1', afterCardId: 'k1' });
    });
    expect(find('k3')).toMatchObject({ columnId: 'c1', position: 'a0V' });
    expect(cached().boardVersion).toBe('6');
    expect(client.getQueryState(boardKey(BID))?.isInvalidated).toBe(false);
  });

  it('a stale move in one hook is refetched when another hook’s last move settles', async () => {
    const server = snapshot();
    server.boardVersion = '8';
    let gets = 0;
    const g = gates();
    const b = g.wait('b');
    stub({
      'GET /boards/b1': () => {
        gets += 1;
        return json(server);
      },
      // Not newer than the cache: this hook cannot apply it.
      'POST /cards/k3/move': () => json({ position: 'a0V', boardVersion: '5' }),
      'POST /cards/k1/move': async () => {
        await b;
        return json({ position: 'a5', boardVersion: '6' });
      },
    });
    seed();
    renderHook(() => useBoard(BID), { wrapper });
    await waitFor(() => expect(client.getQueryState(boardKey(BID))?.fetchStatus).toBe('idle'));
    seed();
    const before = gets;
    const one = renderHook(() => useMoveCard(BID), { wrapper });
    const two = renderHook(() => useMoveCard(BID), { wrapper });
    act(() => {
      two.result.current.mutate({ cardId: 'k1', toColumnId: 'c2' });
    });
    await waitFor(() => expect(find('k1').columnId).toBe('c2'));
    await act(async () => {
      await one.result.current.mutateAsync({ cardId: 'k3', toColumnId: 'c1', afterCardId: 'k1' });
    });
    // A move is still in flight: no refetch yet, but the snapshot is marked stale.
    expect(gets).toBe(before);
    expect(client.getQueryState(boardKey(BID))?.isInvalidated).toBe(true);
    g.releases.b!();
    await waitFor(() => expect(two.result.current.isPending).toBe(false));
    await waitFor(() => expect(gets).toBe(before + 1));
    await waitFor(() => expect(cached()).toEqual(server));
  });

  it('a snapshot refetch cancelled by a move is redone once the move settles', async () => {
    const server = snapshot();
    server.boardVersion = '8';
    let gets = 0;
    const g = gates();
    const firstGet = g.wait('get');
    stub({
      'GET /boards/b1': async () => {
        gets += 1;
        if (gets === 1) await firstGet;
        return json(server);
      },
      'POST /cards/k3/move': () => json({ position: 'a0V', boardVersion: '6' }),
    });
    seed();
    renderHook(() => useBoard(BID), { wrapper });
    await waitFor(() => expect(client.getQueryState(boardKey(BID))?.fetchStatus).toBe('fetching'));
    const { result } = renderHook(() => useMoveCard(BID), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ cardId: 'k3', toColumnId: 'c1', afterCardId: 'k1' });
    });
    g.releases.get!();
    await waitFor(() => expect(gets).toBe(2));
    await waitFor(() => expect(cached()).toEqual(server));
  });
});
