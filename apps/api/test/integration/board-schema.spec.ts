import {
  BOARD_MODES,
  boardRoleSchema,
  boardVisibilitySchema,
  CARD_PRIORITIES,
  COLUMN_CATEGORIES,
  LABEL_COLORS,
} from '@kora/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BoardMode,
  BoardRole,
  BoardVisibility,
  CardPriority,
  ColumnCategory,
  LabelColor,
} from '../../src/generated/prisma/enums';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import {
  addBoardMember,
  createBoard,
  createCard,
  createColumn,
  createUser,
  createWorkspace,
} from '../setup/factories';
import { closeHarness, getPrisma, resetDb } from '../setup/test-app';

let prisma: PrismaService;
beforeAll(async () => {
  prisma = await getPrisma();
});
beforeEach(resetDb);
afterAll(closeHarness);

/** The Postgres constraint a rejected statement violated (Prisma wraps the driver error). */
async function violation(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(
    () => {
      throw new Error('expected the statement to fail');
    },
    (e: unknown) => e,
  );
  return String(err instanceof Error ? err.message : err) + JSON.stringify(err);
}

describe('board, column, label and card tables (T079-T081)', () => {
  it('factories build a board with members, ordered columns and numbered cards', async () => {
    const board = await createBoard();
    const user = await createUser();
    await addBoardMember(board.id, user.id, 'VIEWER');
    const todo = await createColumn(board.id);
    const done = await createColumn(board.id, { category: 'DONE' });
    const first = await createCard(todo.id);
    const second = await createCard(todo.id);

    expect(board.visibility).toBe('PRIVATE');
    expect(board.mode).toBe('KANBAN');
    expect(board.version).toBe(0n);
    expect(todo.position < done.position).toBe(true);
    expect([first.number, second.number]).toEqual([1, 2]);
    expect(first.position < second.position).toBe(true);
    expect(first).toMatchObject({ boardId: board.id, priority: 'NONE', descriptionText: '' });
    expect(
      (await prisma.client.board.findUniqueOrThrow({ where: { id: board.id } })).nextCardNumber,
    ).toBe(3);
    expect(
      await prisma.client.boardMember.findUniqueOrThrow({
        where: { boardId_userId: { boardId: board.id, userId: user.id } },
      }),
    ).toMatchObject({ role: 'VIEWER' });
  });

  it.each([
    ['Board name', 'Board_name_length_check', () => createBoard({ name: '' })],
    ['Board name', 'Board_name_length_check', () => createBoard({ name: 'b'.repeat(101) })],
    [
      'Column name',
      'Column_name_length_check',
      async () => createColumn((await createBoard()).id, { name: '' }),
    ],
    [
      'Column name',
      'Column_name_length_check',
      async () => createColumn((await createBoard()).id, { name: 'c'.repeat(61) }),
    ],
    [
      'Label name',
      'Label_name_length_check',
      async () =>
        prisma.client.label.create({
          data: { boardId: (await createBoard()).id, name: 'l'.repeat(41), color: 'red' },
        }),
    ],
    [
      'Card title',
      'Card_title_length_check',
      async () => createCard((await createColumn((await createBoard()).id)).id, { title: '' }),
    ],
    [
      'Card title',
      'Card_title_length_check',
      async () =>
        createCard((await createColumn((await createBoard()).id)).id, { title: 't'.repeat(201) }),
    ],
  ])('rejects an out-of-range %s (%s)', async (_field, constraint, insert) => {
    expect(await violation(insert())).toContain(constraint);
  });

  it('accepts names and titles at their limits, and an empty label name', async () => {
    const board = await createBoard({ name: 'b'.repeat(100) });
    const column = await createColumn(board.id, { name: 'c'.repeat(60) });
    await createCard(column.id, { title: 't'.repeat(200) });
    await prisma.client.label.create({ data: { boardId: board.id, name: '', color: 'pink' } });
    await prisma.client.label.create({
      data: { boardId: board.id, name: 'l'.repeat(40), color: 'red' },
    });
  });

  it('keeps card numbers unique per board', async () => {
    const column = await createColumn((await createBoard()).id);
    await createCard(column.id, { number: 7 });
    expect(await violation(createCard(column.id, { number: 7 }))).toContain('Unique constraint');
  });

  it('a board delete removes its members, columns, labels, cards and activity', async () => {
    const board = await createBoard();
    await addBoardMember(board.id, board.createdById, 'ADMIN');
    const column = await createColumn(board.id);
    const card = await createCard(column.id);
    await prisma.client.label.create({ data: { boardId: board.id, name: 'x', color: 'blue' } });
    await prisma.client.activityEvent.create({
      data: {
        boardId: board.id,
        cardId: card.id,
        type: 'card.created',
        data: {},
        boardVersion: 1n,
      },
    });

    await prisma.client.board.delete({ where: { id: board.id } });

    const where = { boardId: board.id };
    expect(
      await Promise.all([
        prisma.client.boardMember.count({ where }),
        prisma.client.column.count({ where }),
        prisma.client.label.count({ where }),
        prisma.client.card.count({ where }),
        prisma.client.activityEvent.count({ where }),
      ]),
    ).toEqual([0, 0, 0, 0, 0]);
  });

  it('a workspace delete removes its boards', async () => {
    const workspace = await createWorkspace();
    const board = await createBoard({ workspaceId: workspace.id });
    await createCard((await createColumn(board.id)).id);

    await prisma.client.workspace.delete({ where: { id: workspace.id } });

    expect(await prisma.client.board.count()).toBe(0);
  });

  it('orders mixed-case fractional-index positions by code unit in SQL', async () => {
    // Keys use the digits 0-9A-Za-z: "Zz" < "a0" < "aZ" < "az" by code unit, which a linguistic
    // collation (case-insensitive first pass) would order differently.
    const keys = ['az', 'Zz', 'aZ', 'a0'];
    const board = await createBoard();
    for (const position of keys) await createColumn(board.id, { position });
    const column = await createColumn(board.id, { position: 'b0' });
    for (const position of keys) await createCard(column.id, { position });
    const sorted = ['Zz', 'a0', 'aZ', 'az'];

    const columns = await prisma.client.column.findMany({
      where: { boardId: board.id, position: { lt: 'b0' } },
      orderBy: { position: 'asc' },
    });
    const cards = await prisma.client.card.findMany({
      where: { columnId: column.id },
      orderBy: { position: 'asc' },
    });
    expect(columns.map((c) => c.position)).toEqual(sorted);
    expect(cards.map((c) => c.position)).toEqual(sorted);
  });

  it('stores Card.position and Column.position with the binary "C" collation (invisible to Prisma)', async () => {
    const rows = await prisma.client.$queryRaw<
      { table_name: string; column_name: string; collation_name: string | null }[]
    >`
      SELECT table_name, column_name, collation_name FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND (table_name, column_name) IN (('Card', 'position'), ('Column', 'position'), ('Column', 'name'))
      ORDER BY table_name, column_name`;
    expect(rows).toEqual([
      { table_name: 'Card', column_name: 'position', collation_name: 'C' },
      // Other text columns keep the database default (no explicit collation).
      { table_name: 'Column', column_name: 'name', collation_name: null },
      { table_name: 'Column', column_name: 'position', collation_name: 'C' },
    ]);
  });

  it('refuses to delete a column that still has cards (columns are archived, not deleted)', async () => {
    const column = await createColumn((await createBoard()).id);
    await createCard(column.id);
    expect(await violation(prisma.client.column.delete({ where: { id: column.id } }))).toContain(
      'Card_columnId_fkey',
    );
  });

  it("a card's activity survives the card's permanent delete", async () => {
    const board = await createBoard();
    const card = await createCard((await createColumn(board.id)).id);
    const event = await prisma.client.activityEvent.create({
      data: {
        boardId: board.id,
        cardId: card.id,
        type: 'card.created',
        data: {},
        boardVersion: 1n,
      },
    });

    await prisma.client.card.delete({ where: { id: card.id } });

    expect(
      await prisma.client.activityEvent.findUniqueOrThrow({ where: { id: event.id } }),
    ).toMatchObject({ cardId: null, boardId: board.id });
  });

  it.each([
    ['LabelColor', LabelColor, LABEL_COLORS],
    ['BoardRole', BoardRole, boardRoleSchema.options],
    ['BoardVisibility', BoardVisibility, boardVisibilitySchema.options],
    ['BoardMode', BoardMode, BOARD_MODES],
    ['ColumnCategory', ColumnCategory, COLUMN_CATEGORIES],
    ['CardPriority', CardPriority, CARD_PRIORITIES],
  ])('the %s enum matches @kora/shared', (_name, prismaEnum, shared) => {
    expect(Object.values(prismaEnum)).toEqual([...shared]);
  });

  it('outbox rows get increasing ids and undispatched rows have a partial index', async () => {
    const a = await prisma.client.outboxEvent.create({ data: { topic: 't', payload: {} } });
    const b = await prisma.client.outboxEvent.create({ data: { topic: 't', payload: {} } });
    expect(b.id > a.id).toBe(true);

    const [index] = await prisma.client.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE indexname = 'OutboxEvent_undispatched_idx'`;
    expect(index?.indexdef).toContain('WHERE ("dispatchedAt" IS NULL)');
  });

  it('a processed mutation is keyed by its client mutation id', async () => {
    const user = await createUser();
    const clientMutationId = '01936b2e-7c1a-7cc0-8a8e-3f4b5c6d7e8f';
    await prisma.client.processedMutation.create({
      data: { clientMutationId, userId: user.id, response: { ok: true } },
    });
    expect(
      await violation(
        prisma.client.processedMutation.create({
          data: { clientMutationId, userId: user.id, response: {} },
        }),
      ),
    ).toContain('Unique constraint');
  });
});
