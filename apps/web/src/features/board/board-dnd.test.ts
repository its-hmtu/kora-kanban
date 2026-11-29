import { describe, expect, it } from 'vitest';
import { planCardMove, planColumnMove } from './board-dnd';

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
