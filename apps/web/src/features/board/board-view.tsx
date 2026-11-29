import type { BoardSnapshot, CardSummary, ColumnDto } from '@kora/shared';
import { DndContext, DragOverlay, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import { horizontalListSortingStrategy, SortableContext } from '@dnd-kit/sortable';
import { useIsMutating } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ApiError } from '@/lib/api-client';
import { boardAbilities } from './abilities';
import { AddColumn } from './add-column';
import { deleteBoardMutationKey, useBoard, useMoveCard, useUpdateColumn } from './api';
import {
  boardAnnouncements,
  boardCollisionDetection,
  isBelow,
  planCardMove,
  planColumnMove,
  useBoardSensors,
  type CardDropTarget,
  type CardLists,
  type DragData,
} from './board-dnd';
import { BoardHeader } from './board-header';
import { CardFace, cardTileClass } from './card-tile';
import { Column, type CardReveal } from './column';
import { MoveToDialog } from './move-to-dialog';

/** A board the caller cannot see answers 404 (403 is treated the same). */
const isNotFound = (error: unknown) =>
  error instanceof ApiError && (error.status === 404 || error.status === 403);

/** The board page: loads the snapshot and shows the board, or a not-found / load-error view. */
export function BoardView({ boardId }: { boardId: string }) {
  const { t } = useTranslation('board');
  const board = useBoard(boardId);
  // While a delete is settling, the board is already gone from the cache but its page is still on
  // screen until the navigation lands: keep showing it instead of loading / not-found views.
  const last = useRef(board.data);
  if (board.data) last.current = board.data;
  const deleting = useIsMutating({ mutationKey: deleteBoardMutationKey(boardId) }) > 0;
  if (deleting && last.current) return <Board boardId={boardId} snapshot={last.current} />;
  if (board.isPending) {
    return <p className="text-muted-foreground text-sm">{t('view.loading')}</p>;
  }
  if (board.isError) {
    if (isNotFound(board.error)) {
      return (
        <div data-testid="board-not-found" className="space-y-2">
          <h1 className="text-2xl font-semibold tracking-tight">{t('view.notFound.title')}</h1>
          <p className="text-muted-foreground text-sm">{t('view.notFound.description')}</p>
        </div>
      );
    }
    return (
      <div className="space-y-2">
        <p role="alert" className="text-destructive text-sm">
          {t('view.loadFailed')}
        </p>
        <Button variant="outline" size="sm" onClick={() => void board.refetch()}>
          {t('view.retry')}
        </Button>
      </div>
    );
  }
  return <Board boardId={boardId} snapshot={board.data} />;
}

// Positions compare by code unit, like the API's binary collation.
const byPosition = (a: CardSummary, b: CardSummary) =>
  a.position < b.position
    ? -1
    : a.position > b.position
      ? 1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0;

/** Each column's cards in position order (the cached snapshot's card array is not sorted). */
function groupCards(snapshot: BoardSnapshot): Record<string, CardSummary[]> {
  const lists: Record<string, CardSummary[]> = Object.fromEntries(
    snapshot.columns.map((c) => [c.id, []]),
  );
  for (const card of snapshot.cards) {
    if (card.columnId && lists[card.columnId]) lists[card.columnId]!.push(card);
  }
  for (const list of Object.values(lists)) list.sort(byPosition);
  return lists;
}

/** The snapshot's columns, in `order` while a reorder is in flight (unknown ids dropped, new ones appended). */
function orderColumns(columns: ColumnDto[], order: string[] | null): ColumnDto[] {
  if (!order) return columns;
  const byId = new Map(columns.map((c) => [c.id, c]));
  const ordered = order.flatMap((id) => byId.get(id) ?? []);
  return [...ordered, ...columns.filter((c) => !order.includes(c.id))];
}

interface ActiveDrag {
  id: string;
  type: 'card' | 'column';
}

function Board({ boardId, snapshot }: { boardId: string; snapshot: BoardSnapshot }) {
  const { t } = useTranslation('board');
  const sensors = useBoardSensors();
  const moveCard = useMoveCard(boardId);
  const moveColumn = useUpdateColumn(boardId);
  const [active, setActive] = useState<ActiveDrag | null>(null);
  const [columnOrder, setColumnOrder] = useState<string[] | null>(null);
  const [openCardId, setOpenCardId] = useState<string | null>(null);
  const [movingCardId, setMovingCardId] = useState<string | null>(null);
  const [reveal, setReveal] = useState<CardReveal | null>(null);

  const archived = snapshot.board.archivedAt !== null;
  const abilities = boardAbilities(snapshot.myRole, archived);
  const cardsByColumn = useMemo(() => groupCards(snapshot), [snapshot]);
  const columns = orderColumns(snapshot.columns, columnOrder);
  const columnIds = columns.map((c) => c.id);

  const announcements = useMemo(() => {
    const cards = new Map(snapshot.cards.map((c) => [c.id, c.title]));
    const names = new Map(snapshot.columns.map((c) => [c.id, c.name]));
    return boardAnnouncements(t, {
      cardTitle: (id) => cards.get(id) ?? '',
      columnName: (id) => names.get(id) ?? '',
      columnIds: () => snapshot.columns.map((c) => c.id),
    });
  }, [t, snapshot]);

  const onDragStart = ({ active: { id, data } }: DragStartEvent) => {
    const type = (data.current as DragData | undefined)?.type;
    if (type === 'card' || type === 'column') setActive({ id: String(id), type });
  };

  const onDragEnd = ({ active: dragged, over, activatorEvent }: DragEndEvent) => {
    setActive(null);
    if (!over) return;
    const kind = (dragged.data.current as DragData | undefined)?.type;
    const target = over.data.current as DragData | undefined;
    if (kind === 'card') {
      const drop: CardDropTarget | null =
        target?.type === 'card'
          ? { type: 'card', id: String(over.id), columnId: target.columnId }
          : target?.type === 'column-body'
            ? { type: 'column', columnId: target.columnId }
            : null;
      if (!drop) return;
      const lists: CardLists = Object.fromEntries(
        Object.entries(cardsByColumn).map(([id, cards]) => [id, cards.map((c) => c.id)]),
      );
      const below = isBelow(dragged.rect.current.translated, over.rect);
      const plan = planCardMove(lists, String(dragged.id), drop, below);
      if (!plan) return;
      moveCard.mutate(plan);
      // A keyboard drag keeps the focus on the card, which may now be mounted in another column.
      if (activatorEvent instanceof KeyboardEvent) {
        setReveal({ cardId: plan.cardId, columnId: plan.toColumnId });
      }
    } else if (kind === 'column' && target?.type === 'column') {
      const plan = planColumnMove(columnIds, String(dragged.id), String(over.id));
      if (!plan) return;
      // Shown in the new order at once; the response re-sorts the cached columns.
      setColumnOrder(plan.order);
      moveColumn.mutate(
        { columnId: plan.columnId, afterColumnId: plan.afterColumnId },
        {
          onError: () => toast.error(t('view.moveFailed')),
          onSettled: () => setColumnOrder(null),
        },
      );
    }
  };

  const activeCard =
    active?.type === 'card' ? snapshot.cards.find((c) => c.id === active.id) : undefined;
  const activeColumn =
    active?.type === 'column' ? snapshot.columns.find((c) => c.id === active.id) : undefined;
  const openCard = openCardId ? snapshot.cards.find((c) => c.id === openCardId) : undefined;
  const movingCard = movingCardId ? snapshot.cards.find((c) => c.id === movingCardId) : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <BoardHeader snapshot={snapshot} abilities={abilities} />
      {archived ? (
        <p data-testid="board-archived" className="text-muted-foreground text-sm">
          {t('view.archived')}
        </p>
      ) : null}
      <DndContext
        sensors={sensors}
        collisionDetection={boardCollisionDetection}
        accessibility={{
          announcements,
          screenReaderInstructions: { draggable: t('dnd.instructions') },
        }}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragCancel={() => setActive(null)}
      >
        <div
          role="group"
          aria-label={t('view.columns')}
          className="flex items-start gap-3 overflow-x-auto pb-4"
        >
          <SortableContext items={columnIds} strategy={horizontalListSortingStrategy}>
            {columns.map((column, index) => (
              <Column
                key={column.id}
                boardId={boardId}
                column={column}
                index={index}
                cards={cardsByColumn[column.id] ?? []}
                abilities={abilities}
                dragType={active?.type ?? null}
                activeCardId={active?.type === 'card' ? active.id : null}
                onOpenCard={setOpenCardId}
                onMoveCard={setMovingCardId}
                reveal={reveal?.columnId === column.id ? reveal : null}
                onRevealed={() => setReveal(null)}
              />
            ))}
          </SortableContext>
          {columns.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t('view.noColumns')}</p>
          ) : null}
          {abilities.writeColumns ? <AddColumn boardId={boardId} /> : null}
        </div>
        <DragOverlay>
          {activeCard ? (
            <div data-drag-overlay="" className={`${cardTileClass} w-68 cursor-grabbing shadow-lg`}>
              <CardFace card={activeCard} />
            </div>
          ) : activeColumn ? (
            <div
              data-drag-overlay=""
              className="bg-muted w-72 rounded-lg p-3 text-sm font-semibold shadow-lg"
            >
              {activeColumn.name}
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
      <MoveToDialog
        boardId={boardId}
        card={movingCard ?? null}
        columns={columns}
        cardsByColumn={cardsByColumn}
        onClose={() => setMovingCardId(null)}
        onReveal={(cardId, columnId) => setReveal({ cardId, columnId })}
      />
      <CardDialog card={openCard} onClose={() => setOpenCardId(null)} />
    </div>
  );
}

/** A minimal read-only card view (title and number); US4 replaces it with the card detail. */
function CardDialog({ card, onClose }: { card: CardSummary | undefined; onClose: () => void }) {
  const { t } = useTranslation('board');
  return (
    <Dialog open={!!card} onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        {card ? (
          <DialogHeader>
            <DialogTitle>{card.title}</DialogTitle>
            <DialogDescription>
              {t('card.number', { number: card.number })} · {t('card.dialog.description')}
            </DialogDescription>
          </DialogHeader>
        ) : null}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">{t('card.dialog.close')}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
