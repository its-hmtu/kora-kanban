import {
  positionBetween,
  type ArchivedColumnDto,
  type BoardArchiveItems,
  type BoardDto,
  type BoardMemberDto,
  type BoardMemberInput,
  type BoardSnapshot,
  type CardDetail,
  type CardSummary,
  type ColumnDto,
  type CreateBoardInput,
  type CreateCardInput,
  type CreateColumnInput,
  type DeleteBoardInput,
  type MoveCardInput,
  type MoveCardResult,
  type UpdateBoardInput,
  type UpdateCardInput,
  type UpdateColumnInput,
  type WithBoardVersion,
} from '@kora/shared';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type MutationFunctionContext,
  type QueryClient,
} from '@tanstack/react-query';
import { ApiError, apiFetch } from '@/lib/api-client';

/** These mutations' errors are rendered by their forms/dialogs, so the global error toast is skipped. */
const INLINE = { inlineErrors: true } as const;

export const boardsKey = (wid: string) => ['workspace', wid, 'boards'] as const;
export const archivedBoardsKey = (wid: string) => [...boardsKey(wid), 'archived'] as const;
export const boardKey = (bid: string) => ['board', bid] as const;
export const archiveItemsKey = (bid: string) => ['board', bid, 'archive-items'] as const;

/** Every workspace's board list (a board's workspace is not known to every mutation). */
const refreshBoardLists = (queryClient: QueryClient) =>
  queryClient.invalidateQueries({
    queryKey: ['workspace'],
    predicate: (query) => query.queryKey[2] === 'boards',
  });

/** How far `version` is ahead of `than` (≤ 0: not newer). */
const versionsAhead = (version: string, than: string) => BigInt(version) - BigInt(than);
// Positions are compared by code unit, like the API's binary collation.
const byPosition = (a: { position: string; id: string }, b: { position: string; id: string }) =>
  a.position < b.position
    ? -1
    : a.position > b.position
      ? 1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0;

const invalidateSnapshot = (queryClient: QueryClient, bid: string) =>
  queryClient.invalidateQueries({ queryKey: boardKey(bid), exact: true });

/**
 * Applies a mutation's result to the cached snapshot. Each board change bumps the version by one,
 * so a result exactly one ahead of the cache is applied as is. A result further ahead is applied
 * too, but changes in between are missing from the cache, so it is refetched. A result that is
 * not newer is not applied (the cache may not contain it, so it is refetched rather than dropped).
 */
function patchSnapshot(
  queryClient: QueryClient,
  bid: string,
  boardVersion: string,
  patch: (snapshot: BoardSnapshot) => BoardSnapshot,
) {
  const current = queryClient.getQueryData<BoardSnapshot>(boardKey(bid));
  if (!current) return;
  // Setting the data clears a pending invalidation, which must not be lost.
  const stale = queryClient.getQueryState(boardKey(bid))?.isInvalidated;
  const ahead = versionsAhead(boardVersion, current.boardVersion);
  if (ahead > 0n) {
    queryClient.setQueryData<BoardSnapshot>(boardKey(bid), {
      ...patch(current),
      boardVersion,
    });
  }
  if (ahead !== 1n || stale) void invalidateSnapshot(queryClient, bid);
}

const sortedColumns = (columns: ColumnDto[]) => [...columns].sort(byPosition);
const replaceColumn = (columns: ColumnDto[], column: ColumnDto) =>
  sortedColumns(columns.map((c) => (c.id === column.id ? column : c)));

function toColumn({ id, name, position, category }: ColumnDto): ColumnDto {
  return { id, name, position, category };
}

function toCardSummary(detail: WithBoardVersion<CardDetail>): CardSummary {
  const {
    boardVersion,
    boardId,
    description,
    startDate,
    completedAt,
    archivedAt,
    createdAt,
    updatedAt,
    ...summary
  } = detail;
  void [
    boardVersion,
    boardId,
    description,
    startDate,
    completedAt,
    archivedAt,
    createdAt,
    updatedAt,
  ];
  return summary;
}

function toBoard(response: WithBoardVersion<BoardDto>): BoardDto {
  const { boardVersion, ...board } = response;
  void boardVersion;
  return board;
}

const newMutationId = () => crypto.randomUUID();

/**
 * One clientMutationId per `mutate()` call: TanStack Query passes the same function context to
 * every attempt of one call, so a retry replays the same id instead of minting a new one.
 */
const mutationIds = new WeakMap<MutationFunctionContext, string>();
function mutationIdOf(context: MutationFunctionContext): string {
  let id = mutationIds.get(context);
  if (!id) {
    id = newMutationId();
    mutationIds.set(context, id);
  }
  return id;
}

/** A replayed or repeated delete answers 404: the thing is gone, which is what was asked. */
async function ignoreNotFound<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export function useBoards(wid: string) {
  return useQuery({
    queryKey: boardsKey(wid),
    queryFn: () => apiFetch<BoardDto[]>(`/workspaces/${wid}/boards`),
  });
}

/** The workspace's archived boards (their page offers Restore and Delete to Admins). */
export function useArchivedBoards(wid: string, enabled = true) {
  return useQuery({
    queryKey: archivedBoardsKey(wid),
    queryFn: () => apiFetch<BoardDto[]>(`/workspaces/${wid}/boards?archived=true`),
    enabled,
  });
}

export function useBoard(bid: string) {
  return useQuery({
    queryKey: boardKey(bid),
    queryFn: () => apiFetch<BoardSnapshot>(`/boards/${bid}`),
  });
}

export function useArchiveItems(bid: string, enabled = true) {
  return useQuery({
    queryKey: archiveItemsKey(bid),
    queryFn: () => apiFetch<BoardArchiveItems>(`/boards/${bid}/archive-items`),
    enabled,
    // Archiving elsewhere changes it: always show what the server has when the sheet opens.
    staleTime: 0,
  });
}

export function useCreateBoard(wid: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: INLINE,
    mutationFn: (input: CreateBoardInput) =>
      apiFetch<WithBoardVersion<BoardDto>>(`/workspaces/${wid}/boards`, {
        method: 'POST',
        body: input,
        clientMutationId: newMutationId(),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: boardsKey(wid) }),
  });
}

function useBoardMutation<TVars, TResponse extends { boardVersion: string } | null>(
  bid: string,
  request: (vars: TVars, clientMutationId: string) => Promise<TResponse>,
  patch: (snapshot: BoardSnapshot, response: NonNullable<TResponse>, vars: TVars) => BoardSnapshot,
  options: {
    refreshLists?: boolean;
    inline?: boolean;
    /** Refetch the snapshot too: the change has effects the response does not carry. */
    refetch?: boolean;
    /** The change adds to or removes from the archive. */
    archive?: boolean;
  } = {},
) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: options.inline === false ? undefined : INLINE,
    mutationFn: (vars: TVars, context) => request(vars, mutationIdOf(context)),
    onSuccess: (response, vars) => {
      // No response (a replayed delete): the version it produced is unknown.
      if (response === null) void invalidateSnapshot(queryClient, bid);
      else patchSnapshot(queryClient, bid, response.boardVersion, (s) => patch(s, response, vars));
      if (options.refetch) void invalidateSnapshot(queryClient, bid);
      if (options.archive) void queryClient.invalidateQueries({ queryKey: archiveItemsKey(bid) });
      if (options.refreshLists) return refreshBoardLists(queryClient);
    },
  });
}

export function useUpdateBoard(bid: string) {
  return useBoardMutation(
    bid,
    (input: UpdateBoardInput, clientMutationId) =>
      apiFetch<WithBoardVersion<BoardDto>>(`/boards/${bid}`, {
        method: 'PATCH',
        body: input,
        clientMutationId,
      }),
    (s, response) => ({ ...s, board: toBoard(response) }),
    { refreshLists: true },
  );
}

export function useArchiveBoard(bid: string) {
  return useBoardMutation(
    bid,
    (_: void, clientMutationId) =>
      apiFetch<WithBoardVersion<BoardDto>>(`/boards/${bid}/archive`, {
        method: 'POST',
        clientMutationId,
      }),
    (s, response) => ({ ...s, board: toBoard(response) }),
    { refreshLists: true },
  );
}

export function useRestoreBoard(bid: string) {
  return useBoardMutation(
    bid,
    (_: void, clientMutationId) =>
      apiFetch<WithBoardVersion<BoardDto>>(`/boards/${bid}/restore`, {
        method: 'POST',
        clientMutationId,
      }),
    (s, response) => ({ ...s, board: toBoard(response) }),
    { refreshLists: true },
  );
}

/** Lets the board page tell "being deleted from here" apart from "gone" (the not-found view). */
export const deleteBoardMutationKey = (bid: string) => ['board', bid, 'delete'] as const;

/**
 * A replayed delete answers 404, which the board's absence makes a success for the caller too.
 * `onDeleted` runs while the mutation is still pending, so the board page (which keeps showing
 * the deleted board until the mutation settles, even if something refetches it meanwhile) never
 * flashes a not-found view. The cached board goes once the page has been left.
 */
export function useDeleteBoard(bid: string, onDeleted?: () => unknown) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: deleteBoardMutationKey(bid),
    meta: INLINE,
    mutationFn: async (input: DeleteBoardInput) => {
      await ignoreNotFound(apiFetch<void>(`/boards/${bid}`, { method: 'DELETE', body: input }));
    },
    onSuccess: async () => {
      await refreshBoardLists(queryClient);
      await onDeleted?.();
      queryClient.removeQueries({ queryKey: boardKey(bid) });
    },
  });
}

/** Adds a workspace member to the board or changes their role. */
export function useSetBoardMember(bid: string) {
  return useBoardMutation(
    bid,
    ({ userId, ...input }: BoardMemberInput & { userId: string }, clientMutationId) =>
      apiFetch<WithBoardVersion<BoardMemberDto>>(`/boards/${bid}/members/${userId}`, {
        method: 'PUT',
        body: input,
        clientMutationId,
      }),
    (s) => s,
    // The member list (and the caller's own role, if they changed it) comes from the server.
    { refetch: true },
  );
}

export function useRemoveBoardMember(bid: string) {
  return useBoardMutation(
    bid,
    (userId: string, clientMutationId) =>
      apiFetch<{ boardVersion: string }>(`/boards/${bid}/members/${userId}`, {
        method: 'DELETE',
        clientMutationId,
      }),
    (s) => s,
    { refetch: true },
  );
}

export function useCreateColumn(bid: string) {
  return useBoardMutation(
    bid,
    (input: CreateColumnInput, clientMutationId) =>
      apiFetch<WithBoardVersion<ColumnDto>>(`/boards/${bid}/columns`, {
        method: 'POST',
        body: input,
        clientMutationId,
      }),
    (s, response) => ({ ...s, columns: sortedColumns([...s.columns, toColumn(response)]) }),
  );
}

export function useUpdateColumn(bid: string) {
  return useBoardMutation(
    bid,
    ({ columnId, ...input }: UpdateColumnInput & { columnId: string }, clientMutationId) =>
      apiFetch<WithBoardVersion<ColumnDto>>(`/columns/${columnId}`, {
        method: 'PATCH',
        body: input,
        clientMutationId,
      }),
    (s, response) => ({ ...s, columns: replaceColumn(s.columns, toColumn(response)) }),
  );
}

/** Archiving a column takes its cards off the board with it. */
export function useArchiveColumn(bid: string) {
  return useBoardMutation(
    bid,
    (columnId: string, clientMutationId) =>
      apiFetch<WithBoardVersion<ArchivedColumnDto>>(`/columns/${columnId}/archive`, {
        method: 'POST',
        clientMutationId,
      }),
    (s, response) => ({
      ...s,
      columns: s.columns.filter((c) => c.id !== response.id),
      cards: s.cards.filter((c) => c.columnId !== response.id),
    }),
    { archive: true },
  );
}

/** Brings the column back with the cards archived with it. */
export function useRestoreColumn(bid: string) {
  return useBoardMutation(
    bid,
    (columnId: string, clientMutationId) =>
      apiFetch<WithBoardVersion<ColumnDto>>(`/columns/${columnId}/restore`, {
        method: 'POST',
        clientMutationId,
      }),
    (s) => s,
    { refetch: true, archive: true },
  );
}

export function useRestoreCard(bid: string) {
  return useBoardMutation(
    bid,
    (cardId: string, clientMutationId) =>
      apiFetch<WithBoardVersion<CardDetail>>(`/cards/${cardId}/restore`, {
        method: 'POST',
        clientMutationId,
      }),
    (s) => s,
    { refetch: true, archive: true },
  );
}

export function useCreateCard(bid: string) {
  return useBoardMutation(
    bid,
    ({ columnId, ...input }: CreateCardInput & { columnId: string }, clientMutationId) =>
      apiFetch<WithBoardVersion<CardSummary>>(`/columns/${columnId}/cards`, {
        method: 'POST',
        body: input,
        clientMutationId,
      }),
    (s, { boardVersion, ...card }) => {
      void boardVersion;
      return { ...s, cards: [...s.cards, card] };
    },
  );
}

export function useUpdateCard(bid: string) {
  return useBoardMutation(
    bid,
    ({ cardId, ...input }: UpdateCardInput & { cardId: string }, clientMutationId) =>
      apiFetch<WithBoardVersion<CardDetail>>(`/cards/${cardId}`, {
        method: 'PATCH',
        body: input,
        clientMutationId,
      }),
    (s, response) => {
      const card = toCardSummary(response);
      return { ...s, cards: s.cards.map((c) => (c.id === card.id ? card : c)) };
    },
  );
}

export function useArchiveCard(bid: string) {
  return useBoardMutation(
    bid,
    (cardId: string, clientMutationId) =>
      apiFetch<WithBoardVersion<CardDetail>>(`/cards/${cardId}/archive`, {
        method: 'POST',
        clientMutationId,
      }),
    (s, response) => ({ ...s, cards: s.cards.filter((c) => c.id !== response.id) }),
    { archive: true },
  );
}

/** A 404 (the card is already gone, e.g. a replayed delete) counts as success. */
export function useDeleteCard(bid: string) {
  return useBoardMutation(
    bid,
    (cardId: string, clientMutationId) =>
      ignoreNotFound(
        apiFetch<WithBoardVersion<object>>(`/cards/${cardId}`, {
          method: 'DELETE',
          clientMutationId,
        }),
      ),
    (s, _response, cardId) => ({ ...s, cards: s.cards.filter((c) => c.id !== cardId) }),
    { archive: true },
  );
}

export type MoveCardVariables = MoveCardInput & { cardId: string };

/**
 * The position the API would pick: right after `afterCardId`, else right before `beforeCardId`,
 * else the end of the target column. Provisional until the server answers with the real key.
 */
function provisionalPosition(
  cards: CardSummary[],
  { cardId, toColumnId, afterCardId, beforeCardId }: MoveCardVariables,
): string | undefined {
  const others = cards.filter((c) => c.columnId === toColumnId && c.id !== cardId).sort(byPosition);
  let index = others.length - 1;
  if (afterCardId !== undefined) index = others.findIndex((c) => c.id === afterCardId);
  else if (beforeCardId !== undefined) index = others.findIndex((c) => c.id === beforeCardId) - 1;
  if (afterCardId !== undefined && index < 0) return undefined; // unknown anchor: the server decides
  if (beforeCardId !== undefined && afterCardId === undefined && index < -1) return undefined;
  const before = others[index]?.position;
  const after = others[index + 1]?.position;
  try {
    return positionBetween(before, after);
  } catch {
    return before; // equal neighbour keys cannot be split: sit with the anchor until the server answers
  }
}

/** Lets `useIsMutating`/`isMutating` count the moves in flight. */
export const moveCardMutationKey = (bid: string) => ['board', bid, 'move'] as const;

interface MoveContext {
  cardId: string;
  /** Where the card was, and where this move put it optimistically. */
  from?: { columnId: string | null; position: string };
  optimistic?: { columnId: string; position: string };
}

/**
 * Optimistic move: the card jumps in the cached snapshot at once. Only the moved card is ever
 * rolled back or confirmed, and only while it still holds this move's optimistic values, so
 * overlapping moves, late responses and newer cache versions are never overwritten. A refetch
 * would undo moves still in flight, so whenever the snapshot needs one meanwhile (a move could
 * not be applied cleanly, a response skipped versions, a refetch was cancelled) it is only marked
 * invalidated, and the last move of the board to settle (from any hook) refetches it.
 * Unlike the form mutations this one toasts (there is no inline place for the error).
 */
export function useMoveCard(bid: string) {
  const queryClient = useQueryClient();
  const markStale = () =>
    queryClient.invalidateQueries({ queryKey: boardKey(bid), exact: true, refetchType: 'none' });
  const holdsOptimistic = (card: CardSummary | undefined, { optimistic }: MoveContext) =>
    !!card &&
    !!optimistic &&
    card.columnId === optimistic.columnId &&
    card.position === optimistic.position;
  const cardOf = (cardId: string) =>
    queryClient.getQueryData<BoardSnapshot>(boardKey(bid))?.cards.find((c) => c.id === cardId);
  const updateCard = (cardId: string, change: Partial<CardSummary>, boardVersion?: string) => {
    // Setting the data clears a pending invalidation, which must not be lost.
    const stale = queryClient.getQueryState(boardKey(bid))?.isInvalidated;
    queryClient.setQueryData<BoardSnapshot>(boardKey(bid), (s) =>
      s
        ? {
            ...s,
            ...(boardVersion ? { boardVersion } : {}),
            cards: s.cards.map((c) => (c.id === cardId ? { ...c, ...change } : c)),
          }
        : s,
    );
    if (stale) void markStale();
  };

  return useMutation<WithBoardVersion<MoveCardResult>, Error, MoveCardVariables, MoveContext>({
    mutationKey: moveCardMutationKey(bid),
    mutationFn: ({ cardId, ...input }, context) =>
      apiFetch<WithBoardVersion<MoveCardResult>>(`/cards/${cardId}/move`, {
        method: 'POST',
        body: input,
        clientMutationId: mutationIdOf(context),
      }),
    onMutate: async (vars) => {
      const fetching = queryClient.getQueryState(boardKey(bid))?.fetchStatus === 'fetching';
      await queryClient.cancelQueries({ queryKey: boardKey(bid), exact: true });
      // The cancelled refetch is still owed: redo it once the moves settle.
      if (fetching) await markStale();
      const snapshot = queryClient.getQueryData<BoardSnapshot>(boardKey(bid));
      const card = snapshot?.cards.find((c) => c.id === vars.cardId);
      if (!snapshot || !card) return { cardId: vars.cardId };
      const position = provisionalPosition(snapshot.cards, vars) ?? card.position;
      updateCard(vars.cardId, { columnId: vars.toColumnId, position });
      return {
        cardId: vars.cardId,
        from: { columnId: card.columnId, position: card.position },
        optimistic: { columnId: vars.toColumnId, position },
      };
    },
    onError: (_error, _vars, context) => {
      if (!context?.from) return;
      if (holdsOptimistic(cardOf(context.cardId), context))
        updateCard(context.cardId, context.from);
      else return markStale(); // something else moved the card meanwhile: let the server say where
    },
    onSuccess: ({ position, boardVersion }, vars, context) => {
      const current = queryClient.getQueryData<BoardSnapshot>(boardKey(bid));
      const ahead = current ? versionsAhead(boardVersion, current.boardVersion) : 0n;
      if (context && holdsOptimistic(cardOf(vars.cardId), context) && ahead > 0n) {
        updateCard(vars.cardId, { columnId: vars.toColumnId, position }, boardVersion);
        // Versions in between are someone else's changes, missing from the cache.
        if (ahead > 1n) return markStale();
      } else {
        return markStale();
      }
    },
    onSettled: () => {
      // This move still counts as in flight here; refetch only when the board's last one settles.
      if (
        queryClient.isMutating({ mutationKey: moveCardMutationKey(bid) }) <= 1 &&
        queryClient.getQueryState(boardKey(bid))?.isInvalidated
      ) {
        return queryClient.refetchQueries({ queryKey: boardKey(bid), exact: true });
      }
    },
  });
}
