import type { ClientRect, CollisionDetection, DroppableContainer } from '@dnd-kit/core';
import { describe, expect, it } from 'vitest';
import {
  boardCollisionDetection,
  isBelow,
  planCardMove,
  planColumnMove,
  type DragData,
} from './board-dnd';

const lists = { c1: ['k1', 'k2', 'k3'], c2: ['k4', 'k5'], c3: [] as string[] };

describe('planCardMove', () => {
  it('moves down within a column to just after the card it is over', () => {
    expect(planCardMove(lists, 'k1', { type: 'card', id: 'k2', columnId: 'c1' }, false)).toEqual({
      cardId: 'k1',
      toColumnId: 'c1',
      afterCardId: 'k2',
    });
  });

  it('moves up within a column to the front, anchored before the first card', () => {
    expect(planCardMove(lists, 'k3', { type: 'card', id: 'k1', columnId: 'c1' }, false)).toEqual({
      cardId: 'k3',
      toColumnId: 'c1',
      beforeCardId: 'k1',
    });
  });

  it('is a no-op over itself, or over its own column when it is already last', () => {
    expect(planCardMove(lists, 'k2', { type: 'card', id: 'k2', columnId: 'c1' }, false)).toBeNull();
    expect(planCardMove(lists, 'k3', { type: 'column', columnId: 'c1' }, false)).toBeNull();
  });

  it('goes before or after a card of another column depending on the drop half', () => {
    const over = { type: 'card', id: 'k4', columnId: 'c2' } as const;
    expect(planCardMove(lists, 'k1', over, false)).toEqual({
      cardId: 'k1',
      toColumnId: 'c2',
      beforeCardId: 'k4',
    });
    expect(planCardMove(lists, 'k1', over, true)).toEqual({
      cardId: 'k1',
      toColumnId: 'c2',
      afterCardId: 'k4',
    });
  });

  it('appends when dropped on a column body, with no anchor in an empty column', () => {
    expect(planCardMove(lists, 'k1', { type: 'column', columnId: 'c2' }, false)).toEqual({
      cardId: 'k1',
      toColumnId: 'c2',
      afterCardId: 'k5',
    });
    expect(planCardMove(lists, 'k1', { type: 'column', columnId: 'c3' }, false)).toEqual({
      cardId: 'k1',
      toColumnId: 'c3',
    });
    expect(planCardMove(lists, 'k1', { type: 'column', columnId: 'c1' }, false)).toEqual({
      cardId: 'k1',
      toColumnId: 'c1',
      afterCardId: 'k3',
    });
  });
});

describe('planColumnMove', () => {
  const ids = ['a', 'b', 'c'];
  it('names the new left neighbour, null for the front', () => {
    expect(planColumnMove(ids, 'a', 'c')).toEqual({
      columnId: 'a',
      afterColumnId: 'c',
      order: ['b', 'c', 'a'],
    });
    expect(planColumnMove(ids, 'c', 'a')).toEqual({
      columnId: 'c',
      afterColumnId: null,
      order: ['c', 'a', 'b'],
    });
    expect(planColumnMove(ids, 'a', 'b')).toEqual({
      columnId: 'a',
      afterColumnId: 'b',
      order: ['b', 'a', 'c'],
    });
  });

  it('is a no-op over itself or an unknown column', () => {
    expect(planColumnMove(ids, 'b', 'b')).toBeNull();
    expect(planColumnMove(ids, 'b', 'zz')).toBeNull();
  });
});

const box = (left: number, top: number, width: number, height: number): ClientRect => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

/**
 * Column c1 (body x 0..280, y 100..700) with cards k1 (y 100..172) and k2 (y 180..252), 8px gap
 * between them; column c2 (body x 300..580) is empty. The dragged card k9 comes from elsewhere.
 */
function collide(pointer: { x: number; y: number }, { keyboard = false } = {}) {
  const droppables: [string, DragData, ClientRect][] = [
    ['column-body:c1', { type: 'column-body', columnId: 'c1' }, box(0, 100, 280, 600)],
    ['k1', { type: 'card', columnId: 'c1' }, box(10, 100, 260, 72)],
    ['k2', { type: 'card', columnId: 'c1' }, box(10, 180, 260, 72)],
    ['column-body:c2', { type: 'column-body', columnId: 'c2' }, box(300, 100, 280, 600)],
  ];
  const containers = droppables.map(
    ([id, data]) =>
      ({ id, key: id, data: { current: data }, disabled: false }) as unknown as DroppableContainer,
  );
  const args = {
    active: { id: 'k9', data: { current: { type: 'card', columnId: 'c3' } } },
    collisionRect: box(pointer.x - 130, pointer.y - 36, 260, 72),
    droppableRects: new Map(droppables.map(([id, , rect]) => [id, rect])),
    droppableContainers: containers,
    // A keyboard drag has no pointer; only the dragged rect (centred on `pointer` here) moves.
    pointerCoordinates: keyboard ? null : pointer,
  } as unknown as Parameters<CollisionDetection>[0];
  return boardCollisionDetection(args).map((c) => c.id);
}

describe('boardCollisionDetection', () => {
  it('hits the card under the pointer', () => {
    expect(collide({ x: 100, y: 200 })[0]).toBe('k2');
  });

  it('resolves the gap between two cards to the closest card, not the column end', () => {
    expect(collide({ x: 100, y: 175 })[0]).toBe('k1');
    expect(collide({ x: 100, y: 178 })[0]).toBe('k2');
  });

  it('keeps the column body below the last card and in an empty column', () => {
    expect(collide({ x: 100, y: 400 })).toEqual(['column-body:c1']);
    expect(collide({ x: 400, y: 300 })).toEqual(['column-body:c2']);
  });

  it('with the keyboard, targets what the dragged card was moved onto, even an empty column', () => {
    // Arrow keys move the card to the top of the next column's (empty) body: not back to c1.
    expect(collide({ x: 440, y: 136 }, { keyboard: true })).toEqual(['column-body:c2']);
    expect(collide({ x: 140, y: 216 }, { keyboard: true })).toEqual(['k2']);
  });
});

describe('isBelow', () => {
  const over = box(0, 100, 260, 72); // centre y = 136
  it("compares the dragged rect's centre with the target's centre", () => {
    // Top edge above the target's centre, but most of the card below it.
    expect(isBelow(box(0, 120, 260, 72), over)).toBe(true);
    expect(isBelow(box(0, 60, 260, 72), over)).toBe(false);
    expect(isBelow(null, over)).toBe(false);
  });
});
