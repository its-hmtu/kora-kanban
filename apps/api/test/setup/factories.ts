import { randomUUID } from 'node:crypto';
import { positionBetween, type BoardRole, type WorkspaceRole } from '@kora/shared';
import type { Prisma } from '../../src/generated/prisma/client';
import { getPrisma } from './test-app';

/** Creates a verified user with a unique realistic email. Extend with other entities per story. */
export async function createUser(overrides: Partial<Prisma.UserUncheckedCreateInput> = {}) {
  const prisma = await getPrisma();
  const tag = randomUUID().slice(0, 8);
  const data: Prisma.UserUncheckedCreateInput = {
    email: `user.${tag}@example.com`,
    name: `Test User ${tag}`,
    emailVerifiedAt: new Date(),
    ...overrides,
  };
  return prisma.client.user.create({ data });
}

/** Creates a workspace with a unique slug. `createdById` defaults to a fresh user (not made a member). */
export async function createWorkspace(
  overrides: Partial<Prisma.WorkspaceUncheckedCreateInput> = {},
) {
  const prisma = await getPrisma();
  const tag = randomUUID().slice(0, 8);
  const createdById = overrides.createdById ?? (await createUser()).id;
  return prisma.client.workspace.create({
    data: { name: `Workspace ${tag}`, slug: `ws-${tag}`, ...overrides, createdById },
  });
}

/** Adds a user to a workspace with the given role. */
export async function addMember(
  workspaceId: string,
  userId: string,
  role: WorkspaceRole = 'MEMBER',
) {
  const prisma = await getPrisma();
  return prisma.client.workspaceMember.create({ data: { workspaceId, userId, role } });
}

/**
 * Creates a board (PRIVATE unless overridden). `workspaceId` defaults to a fresh workspace and
 * `createdById` to a fresh user (not made a workspace or board member); `updatedById` defaults to
 * `createdById`. Version stays 0: these rows bypass BoardTxService.
 */
export async function createBoard(overrides: Partial<Prisma.BoardUncheckedCreateInput> = {}) {
  const prisma = await getPrisma();
  const tag = randomUUID().slice(0, 8);
  const createdById = overrides.createdById ?? (await createUser()).id;
  const workspaceId = overrides.workspaceId ?? (await createWorkspace({ createdById })).id;
  return prisma.client.board.create({
    data: {
      name: `Board ${tag}`,
      visibility: 'PRIVATE',
      updatedById: createdById,
      ...overrides,
      createdById,
      workspaceId,
    },
  });
}

/** Gives a user an explicit board role. */
export async function addBoardMember(boardId: string, userId: string, role: BoardRole = 'MEMBER') {
  const prisma = await getPrisma();
  return prisma.client.boardMember.create({ data: { boardId, userId, role } });
}

/**
 * Appends a TODO column after the board's last column (archived ones included). Created and
 * updated by the board's creator unless overridden.
 */
export async function createColumn(
  boardId: string,
  overrides: Partial<Omit<Prisma.ColumnUncheckedCreateInput, 'boardId'>> = {},
) {
  const prisma = await getPrisma();
  const tag = randomUUID().slice(0, 8);
  const board = await prisma.client.board.findUniqueOrThrow({ where: { id: boardId } });
  const last = await prisma.client.column.findFirst({
    where: { boardId },
    orderBy: { position: 'desc' },
  });
  const createdById = overrides.createdById ?? board.createdById;
  return prisma.client.column.create({
    data: {
      name: `Column ${tag}`,
      position: positionBetween(last?.position ?? null, null),
      category: 'TODO',
      updatedById: createdById,
      ...overrides,
      createdById,
      boardId,
    },
  });
}

/**
 * Appends a card to the end of a column, taking the board's next card number (unless `number` is
 * given). Created and updated by the board's creator unless overridden.
 */
export async function createCard(
  columnId: string,
  overrides: Partial<Omit<Prisma.CardUncheckedCreateInput, 'boardId' | 'columnId'>> = {},
) {
  const prisma = await getPrisma();
  const tag = randomUUID().slice(0, 8);
  const { boardId } = await prisma.client.column.findUniqueOrThrow({ where: { id: columnId } });
  const board = await prisma.client.board.update({
    where: { id: boardId },
    data: { nextCardNumber: { increment: 1 } },
  });
  const last = await prisma.client.card.findFirst({
    where: { columnId },
    orderBy: { position: 'desc' },
  });
  const createdById = overrides.createdById ?? board.createdById;
  return prisma.client.card.create({
    data: {
      number: board.nextCardNumber - 1,
      title: `Card ${tag}`,
      position: positionBetween(last?.position ?? null, null),
      updatedById: createdById,
      ...overrides,
      createdById,
      boardId,
      columnId,
    },
  });
}
