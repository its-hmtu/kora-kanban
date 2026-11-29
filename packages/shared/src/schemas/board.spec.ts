import { describe, expect, it } from 'vitest';
import {
  boardMemberSchema,
  createBoardSchema,
  createColumnSchema,
  deleteBoardSchema,
  updateBoardSchema,
  updateColumnSchema,
} from './board';

const A = '01936b2e-7c1a-7cc0-8a8e-3f4b5c6d7e8f';
const B = '01936b2e-7c1a-7cc0-8a8e-3f4b5c6d7e90';

describe('createBoardSchema', () => {
  it('trims the name, enforces 1..100 and defaults to a private board from the default template', () => {
    expect(createBoardSchema.parse({ name: '  Roadmap ' })).toEqual({
      name: 'Roadmap',
      visibility: 'PRIVATE',
      template: 'default',
    });
    expect(createBoardSchema.safeParse({ name: '   ' }).success).toBe(false);
    expect(createBoardSchema.safeParse({ name: 'n'.repeat(100) }).success).toBe(true);
    expect(createBoardSchema.safeParse({ name: 'n'.repeat(101) }).success).toBe(false);
  });

  it('accepts the visibilities and templates and nothing else', () => {
    expect(
      createBoardSchema.parse({ name: 'B', visibility: 'WORKSPACE', template: 'blank' }),
    ).toEqual({ name: 'B', visibility: 'WORKSPACE', template: 'blank' });
    expect(createBoardSchema.safeParse({ name: 'B', visibility: 'PUBLIC' }).success).toBe(false);
    expect(createBoardSchema.safeParse({ name: 'B', template: 'scrum' }).success).toBe(false);
  });
});

describe('updateBoardSchema', () => {
  it('takes name and/or visibility, at least one, and rejects unknown keys', () => {
    expect(updateBoardSchema.parse({ name: ' New ' })).toEqual({ name: 'New' });
    expect(updateBoardSchema.parse({ visibility: 'WORKSPACE' })).toEqual({
      visibility: 'WORKSPACE',
    });
    expect(updateBoardSchema.safeParse({}).success).toBe(false);
    expect(updateBoardSchema.safeParse({ name: 'n'.repeat(101) }).success).toBe(false);
    expect(updateBoardSchema.safeParse({ name: 'ok', mode: 'SCRUM' }).success).toBe(false);
  });
});

describe('deleteBoardSchema', () => {
  it('requires a confirm string', () => {
    expect(deleteBoardSchema.parse({ confirm: 'Roadmap' })).toEqual({ confirm: 'Roadmap' });
    expect(deleteBoardSchema.safeParse({}).success).toBe(false);
  });
});

describe('createColumnSchema', () => {
  it('trims the name, enforces 1..60 and takes an optional afterColumnId uuid', () => {
    expect(createColumnSchema.parse({ name: ' Doing ' })).toEqual({ name: 'Doing' });
    expect(createColumnSchema.parse({ name: 'Doing', afterColumnId: A })).toEqual({
      name: 'Doing',
      afterColumnId: A,
    });
    expect(createColumnSchema.safeParse({ name: '' }).success).toBe(false);
    expect(createColumnSchema.safeParse({ name: 'n'.repeat(60) }).success).toBe(true);
    expect(createColumnSchema.safeParse({ name: 'n'.repeat(61) }).success).toBe(false);
    expect(createColumnSchema.safeParse({ name: 'ok', afterColumnId: 'x' }).success).toBe(false);
  });
});

describe('updateColumnSchema', () => {
  it('renames, recategorizes and reorders by neighbour ids', () => {
    expect(updateColumnSchema.parse({ name: ' Review ' })).toEqual({ name: 'Review' });
    expect(updateColumnSchema.parse({ category: 'DONE' })).toEqual({ category: 'DONE' });
    expect(updateColumnSchema.parse({ afterColumnId: A, beforeColumnId: B })).toEqual({
      afterColumnId: A,
      beforeColumnId: B,
    });
    expect(updateColumnSchema.parse({ afterColumnId: null })).toEqual({ afterColumnId: null });
    expect(updateColumnSchema.parse({ beforeColumnId: null })).toEqual({ beforeColumnId: null });
  });

  it('rejects an empty patch, a client-chosen position, bad ids, names and categories', () => {
    expect(updateColumnSchema.safeParse({}).success).toBe(false);
    expect(updateColumnSchema.safeParse({ position: 'a0' }).success).toBe(false);
    expect(updateColumnSchema.safeParse({ afterColumnId: 'x' }).success).toBe(false);
    expect(updateColumnSchema.safeParse({ name: 'n'.repeat(61) }).success).toBe(false);
    expect(updateColumnSchema.safeParse({ category: 'BLOCKED' }).success).toBe(false);
  });
});

describe('boardMemberSchema', () => {
  it('accepts the board roles only', () => {
    for (const role of ['ADMIN', 'MEMBER', 'VIEWER']) {
      expect(boardMemberSchema.parse({ role })).toEqual({ role });
    }
    expect(boardMemberSchema.safeParse({ role: 'OWNER' }).success).toBe(false);
    expect(boardMemberSchema.safeParse({}).success).toBe(false);
  });
});
