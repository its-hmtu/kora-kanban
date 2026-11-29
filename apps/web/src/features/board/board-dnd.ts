import {
  closestCenter,
  closestCorners,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type Announcements,
  type CollisionDetection,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import { arrayMove, sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import type { TFunction } from 'i18next';
import type { MoveCardVariables } from './api';

/**
 * `data` of the board's draggables and droppables. A card is a sortable item; a column is a
 * sortable item (dragged by its handle) and also owns a `column-body` droppable, so a card can be
 * dropped into an empty column or below its last card.
 */
export type DragData =
  | { type: 'card'; columnId: string }
  | { type: 'column' }
  | { type: 'column-body'; columnId: string };

/** Where a dragged card was released. */
export type CardDropTarget =
  { type: 'card'; id: string; columnId: string } | { type: 'column'; columnId: string };

/**
 * Pointer drags start after 5px of movement, so a click still opens a card. Keyboard drags start
 * on Space only (Enter opens the card), move with the arrow keys between sortable neighbours and
 * end on Space; Escape cancels. Tab does not drop (the instructions name only Space and Escape).
 */
export function useBoardSensors() {
  return useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: { start: ['Space'], cancel: ['Escape'], end: ['Space'] },
    }),
  );
}

/** Card ids of each column, in position order. */
export type CardLists = Readonly<Record<string, readonly string[]>>;

/**
 * The move request for dropping `cardId` on `over`, or null when it would not change anything.
 * Over a card of its own column the card takes that card's place (like `arrayMove`); over a card
 * of another column it goes before it, or after it when dropped on its lower half (`below`); over
 * a column body it goes to the end. The request names one neighbour: the card before it, else the
 * card after it, else none (an empty column).
 */
export function planCardMove(
  lists: CardLists,
  cardId: string,
  over: CardDropTarget,
  below: boolean,
): MoveCardVariables | null {
  const fromColumnId = Object.keys(lists).find((id) => lists[id]!.includes(cardId));
  const toColumnId = over.columnId;
  const target = [...(lists[toColumnId] ?? [])];
  let order: string[];
  if (fromColumnId === toColumnId) {
    const from = target.indexOf(cardId);
    const to = over.type === 'card' ? target.indexOf(over.id) : target.length - 1;
    if (from === to || to < 0) return null;
    order = arrayMove(target, from, to);
  } else {
    const index = over.type === 'card' ? target.indexOf(over.id) + (below ? 1 : 0) : target.length;
    order = [...target.slice(0, index), cardId, ...target.slice(index)];
  }
  const index = order.indexOf(cardId);
  const after = order[index - 1];
  const before = order[index + 1];
  return {
    cardId,
    toColumnId,
    ...(after ? { afterCardId: after } : before ? { beforeCardId: before } : {}),
  };
}

/** A column reorder: the column, its new left neighbour (null = the front) and the new order. */
export interface ColumnMovePlan {
  columnId: string;
  afterColumnId: string | null;
  order: string[];
}

export function planColumnMove(
  columnIds: readonly string[],
  columnId: string,
  overId: string,
): ColumnMovePlan | null {
  const from = columnIds.indexOf(columnId);
  const to = columnIds.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return null;
  const order = arrayMove([...columnIds], from, to);
  return { columnId, afterColumnId: order[to - 1] ?? null, order };
}

/**
 * Pointer drags hit what is under the pointer; otherwise (always for a keyboard drag, which has no
 * pointer) the single closest droppable by corners.
 * Cards win over the column body around them. When only a column body is hit while the pointer is
 * level with that column's cards (the gap between two cards), the closest of those cards wins, so
 * a release between cards lands there rather than at the end of the column; below the last
 * rendered card, and in an empty column, the body stays the target (append). Droppables of the
 * other kind are disabled during a drag, so a card never lands on a column handle and a column
 * never on a card.
 */
export const boardCollisionDetection: CollisionDetection = (args) => {
  const within = pointerWithin(args);
  // Without a hit under the pointer (always so for a keyboard drag) only the closest droppable
  // counts: closestCorners ranks every droppable, and a farther card must not win over it.
  const hits = within.length > 0 ? within : closestCorners(args).slice(0, 1);
  const dataOf = (id: UniqueIdentifier) =>
    args.droppableContainers.find((d) => d.id === id)?.data.current as DragData | undefined;
  const cards = hits.filter((hit) => dataOf(hit.id)?.type === 'card');
  if (cards.length > 0) return cards;
  const body = hits.map((hit) => dataOf(hit.id)).find((data) => data?.type === 'column-body');
  if (body?.type !== 'column-body' || !args.pointerCoordinates) return hits;
  const columnCards = args.droppableContainers.filter((d) => {
    const data = d.data.current as DragData | undefined;
    return data?.type === 'card' && data.columnId === body.columnId;
  });
  const lastBottom = Math.max(
    ...columnCards.map((d) => args.droppableRects.get(d.id)?.bottom ?? -Infinity),
  );
  if (args.pointerCoordinates.y > lastBottom) return hits;
  const [closest] = closestCenter({ ...args, droppableContainers: columnCards });
  return closest ? [closest] : hits;
};

/**
 * Whether a card dropped on `over` goes after it: the dragged rect's centre is below the
 * target's centre. No rect (not measured) counts as above.
 */
export function isBelow(
  dragged: { top: number; height: number } | null,
  over: { top: number; height: number },
): boolean {
  return !!dragged && dragged.top + dragged.height / 2 > over.top + over.height / 2;
}

/** What the announcements need to name things; read at announcement time. */
export interface BoardNames {
  cardTitle(id: string): string;
  columnName(id: string): string;
  columnIds(): readonly string[];
}

/** Screen-reader announcements for card and column drags (dnd-kit's live region). */
export function boardAnnouncements(t: TFunction, names: BoardNames): Announcements {
  const kind = (data: unknown) => (data as DragData | undefined)?.type;
  const overColumn = (over: { id: UniqueIdentifier; data: { current?: unknown } }) => {
    const data = over.data.current as DragData | undefined;
    if (data?.type === 'card' || data?.type === 'column-body') return data.columnId;
    return String(over.id);
  };
  const cardOver = (
    title: string,
    over: Parameters<NonNullable<Announcements['onDragOver']>>[0]['over'],
  ) => {
    if (!over) return t('board:dnd.card.overNone', { title });
    const column = names.columnName(overColumn(over));
    return kind(over.data.current) === 'card'
      ? t('board:dnd.card.overCard', { title, target: names.cardTitle(String(over.id)), column })
      : t('board:dnd.card.overColumn', { title, column });
  };
  return {
    onDragStart({ active }) {
      const id = String(active.id);
      return kind(active.data.current) === 'card'
        ? t('board:dnd.card.start', { title: names.cardTitle(id) })
        : t('board:dnd.column.start', { name: names.columnName(id) });
    },
    onDragOver({ active, over }) {
      const id = String(active.id);
      // Right after pickup the item is over itself: keep the pickup announcement.
      if (over?.id === active.id) return undefined;
      if (kind(active.data.current) === 'card') return cardOver(names.cardTitle(id), over);
      const name = names.columnName(id);
      return over
        ? t('board:dnd.column.over', { name, target: names.columnName(String(over.id)) })
        : t('board:dnd.column.overNone', { name });
    },
    onDragEnd({ active, over }) {
      const id = String(active.id);
      if (kind(active.data.current) === 'card') {
        const title = names.cardTitle(id);
        return over
          ? t('board:dnd.card.dropped', { title, column: names.columnName(overColumn(over)) })
          : t('board:dnd.card.droppedNone', { title });
      }
      const name = names.columnName(id);
      const ids = names.columnIds();
      return over
        ? t('board:dnd.column.dropped', {
            name,
            position: ids.indexOf(String(over.id)) + 1,
            count: ids.length,
          })
        : t('board:dnd.column.droppedNone', { name });
    },
    onDragCancel({ active }) {
      const id = String(active.id);
      return kind(active.data.current) === 'card'
        ? t('board:dnd.card.cancelled', { title: names.cardTitle(id) })
        : t('board:dnd.column.cancelled', { name: names.columnName(id) });
    },
  };
}
