import { describe, expect, it } from 'vitest';
import { createCardSchema, moveCardSchema, updateCardSchema } from './card';

const A = '01936b2e-7c1a-7cc0-8a8e-3f4b5c6d7e8f';
const B = '01936b2e-7c1a-7cc0-8a8e-3f4b5c6d7e90';
const C = '01936b2e-7c1a-7cc0-8a8e-3f4b5c6d7e91';
const D = '01936b2e-7c1a-7cc0-8a8e-3f4b5c6d7e92';

describe('createCardSchema', () => {
  it('trims the title and enforces 1..200', () => {
    expect(createCardSchema.parse({ title: '  Fix login  ' })).toEqual({ title: 'Fix login' });
    expect(createCardSchema.safeParse({ title: '   ' }).success).toBe(false);
    expect(createCardSchema.safeParse({ title: 't'.repeat(200) }).success).toBe(true);
    expect(createCardSchema.safeParse({ title: 't'.repeat(201) }).success).toBe(false);
  });

  it('takes an optional afterCardId uuid', () => {
    expect(createCardSchema.parse({ title: 'T', afterCardId: A })).toEqual({
      title: 'T',
      afterCardId: A,
    });
    expect(createCardSchema.safeParse({ title: 'T', afterCardId: 'x' }).success).toBe(false);
  });
});

describe('moveCardSchema', () => {
  it('requires toColumnId and takes optional neighbour and swimlane ids', () => {
    expect(moveCardSchema.parse({ toColumnId: A })).toEqual({ toColumnId: A });
    const full = { toColumnId: A, afterCardId: B, beforeCardId: C, toSwimlaneId: D };
    expect(moveCardSchema.parse(full)).toEqual(full);
  });

  it('rejects a missing or malformed id', () => {
    expect(moveCardSchema.safeParse({}).success).toBe(false);
    expect(moveCardSchema.safeParse({ toColumnId: 'col' }).success).toBe(false);
    expect(moveCardSchema.safeParse({ toColumnId: A, afterCardId: 'x' }).success).toBe(false);
    expect(moveCardSchema.safeParse({ toColumnId: A, beforeCardId: 1 }).success).toBe(false);
    expect(moveCardSchema.safeParse({ toColumnId: A, toSwimlaneId: '' }).success).toBe(false);
  });
});

describe('updateCardSchema', () => {
  it('takes a trimmed title of 1..200', () => {
    expect(updateCardSchema.parse({ title: '  Renamed ' })).toEqual({ title: 'Renamed' });
    expect(updateCardSchema.safeParse({ title: '  ' }).success).toBe(false);
    expect(updateCardSchema.safeParse({ title: 't'.repeat(200) }).success).toBe(true);
    expect(updateCardSchema.safeParse({ title: 't'.repeat(201) }).success).toBe(false);
  });

  it('rejects an empty patch and unknown fields', () => {
    expect(updateCardSchema.safeParse({}).success).toBe(false);
    expect(updateCardSchema.safeParse({ title: 'T', priority: 'HIGH' }).success).toBe(false);
  });
});
