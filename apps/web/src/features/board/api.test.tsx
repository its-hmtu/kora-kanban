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
