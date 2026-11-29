import { createBoardSchema, type ColumnCategory } from '@kora/shared';
import type { PrismaService } from '../../src/infra/prisma/prisma.service';
import { PasswordService } from '../../src/modules/auth/password.service';
import { type Clock, systemClock } from '../../src/modules/auth/session.service';
import { BoardMembersService } from '../../src/modules/boards/board-members.service';
import { BoardTxService } from '../../src/modules/boards/board-tx.service';
import { BoardsService } from '../../src/modules/boards/boards.service';
import { CardsService } from '../../src/modules/cards/cards.service';
import { slugify, withSlugSuffix } from '../../src/modules/workspaces/slug';

/**
 * Demo seed (T100, `pnpm --filter @kora/api db:seed`): the verified user `demo@kora.local` /
 * `demo-password-123`, the workspace "Demo", and a board with the default columns and 8 cards.
 *
 * Board and cards are written through the real services (BoardTxService), so the board version,
 * activity and outbox match what the API would have produced. Idempotent: each piece is looked up
 * first and only what is missing is created, so a re-run (or a re-run after a partial run) never
 * duplicates anything.
 */

export const DEMO_EMAIL = 'demo@kora.local';
export const DEMO_PASSWORD = 'demo-password-123';
export const DEMO_NAME = 'Demo User';
export const DEMO_WORKSPACE_NAME = 'Demo';
export const DEMO_BOARD_NAME = 'Demo board';

/** The 8 demo cards, in order, with the default column (by category) each one starts in. */
const DEMO_CARDS: { title: string; category: ColumnCategory }[] = [
  { title: 'Sketch the onboarding flow', category: 'TODO' },
  { title: 'Write the release notes', category: 'TODO' },
  { title: 'Plan the team retrospective', category: 'TODO' },
  { title: 'Collect feedback from beta users', category: 'TODO' },
  { title: 'Design the settings page', category: 'IN_PROGRESS' },
  { title: 'Fix the login redirect bug', category: 'IN_PROGRESS' },
  { title: 'Set up the project board', category: 'DONE' },
  { title: 'Invite the team', category: 'DONE' },
];

export interface DemoSeedResult {
  userId: string;
  workspaceId: string;
  boardId: string;
}

export async function seedDemo(
  prisma: PrismaService,
  clock: Clock = systemClock,
): Promise<DemoSeedResult> {
  const boardTx = new BoardTxService(prisma, clock);
  const boards = new BoardsService(
    prisma,
    boardTx,
    new BoardMembersService(prisma, boardTx),
    clock,
  );
  const cards = new CardsService(prisma, boardTx, clock);

  const userId = await ensureUser(prisma, clock);
  const workspaceId = await ensureWorkspace(prisma, userId);

  const existingBoard = await prisma.client.board.findFirst({
    where: { workspaceId, name: DEMO_BOARD_NAME },
    select: { id: true },
  });
  const boardId =
    existingBoard?.id ??
    (
      await boards.create(
        workspaceId,
        userId,
        null,
        createBoardSchema.parse({ name: DEMO_BOARD_NAME, template: 'default' }),
      )
    ).result.id;

  const columns = await prisma.client.column.findMany({
    where: { boardId, archivedAt: null },
    select: { id: true, category: true },
  });
  const present = new Set(
    (await prisma.client.card.findMany({ where: { boardId }, select: { title: true } })).map(
      (card) => card.title,
    ),
  );
  for (const { title, category } of DEMO_CARDS) {
    if (present.has(title)) continue;
    const column = columns.find((c) => c.category === category);
    if (!column) throw new Error(`Demo board has no live ${category} column`);
    await cards.create(column.id, userId, null, { title });
  }

  return { userId, workspaceId, boardId };
}

/** The demo user, created verified with the demo password if missing; left as-is otherwise. */
async function ensureUser(prisma: PrismaService, clock: Clock): Promise<string> {
  const existing = await prisma.client.user.findUnique({
    where: { email: DEMO_EMAIL },
    select: { id: true },
  });
  if (existing) return existing.id;
  const user = await prisma.client.user.create({
    data: {
      email: DEMO_EMAIL,
      name: DEMO_NAME,
      passwordHash: await new PasswordService().hash(DEMO_PASSWORD),
      emailVerifiedAt: clock.now(),
    },
    select: { id: true },
  });
  return user.id;
}

/** The "Demo" workspace the demo user created (as its OWNER); slug `demo`, suffixed when taken. */
async function ensureWorkspace(prisma: PrismaService, userId: string): Promise<string> {
  const existing = await prisma.client.workspace.findFirst({
    where: {
      name: DEMO_WORKSPACE_NAME,
      createdById: userId,
      members: { some: { userId, role: 'OWNER' } },
    },
    select: { id: true },
  });
  if (existing) return existing.id;
  const base = slugify(DEMO_WORKSPACE_NAME);
  const taken = await prisma.client.workspace.findUnique({ where: { slug: base } });
  const workspace = await prisma.client.workspace.create({
    data: {
      name: DEMO_WORKSPACE_NAME,
      slug: taken ? withSlugSuffix(base) : base,
      createdById: userId,
      members: { create: { userId, role: 'OWNER' } },
    },
    select: { id: true },
  });
  return workspace.id;
}
