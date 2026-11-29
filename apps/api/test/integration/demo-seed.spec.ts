import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEMO_BOARD_NAME,
  DEMO_EMAIL,
  DEMO_PASSWORD,
  DEMO_WORKSPACE_NAME,
  seedDemo,
} from '../../prisma/seed/demo';
import { PasswordService } from '../../src/modules/auth/password.service';
import { createUser, createWorkspace } from '../setup/factories';
import { closeHarness, getPrisma, resetDb } from '../setup/test-app';

afterAll(closeHarness);
beforeEach(resetDb);

describe('seedDemo (T100, db:seed)', () => {
  it('creates the verified demo user, workspace "Demo", and a board with the default columns and 8 cards', async () => {
    const prisma = await getPrisma();
    const { userId, workspaceId, boardId } = await seedDemo(prisma);

    expect(DEMO_EMAIL).toBe('demo@kora.local');
    expect(DEMO_PASSWORD).toBe('demo-password-123');
    expect(DEMO_WORKSPACE_NAME).toBe('Demo');

    const user = await prisma.client.user.findUniqueOrThrow({ where: { email: DEMO_EMAIL } });
    expect(user.id).toBe(userId);
    expect(user.emailVerifiedAt).not.toBeNull();
    expect(await new PasswordService().verify(user.passwordHash!, DEMO_PASSWORD)).toBe(true);

    const workspace = await prisma.client.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      include: { members: true },
    });
    expect(workspace.name).toBe('Demo');
    expect(workspace.members).toEqual([expect.objectContaining({ userId, role: 'OWNER' })]);

    const board = await prisma.client.board.findUniqueOrThrow({
      where: { id: boardId },
      include: { members: true },
    });
    expect(board).toMatchObject({ workspaceId, name: DEMO_BOARD_NAME, archivedAt: null });
    expect(board.members).toEqual([expect.objectContaining({ userId, role: 'ADMIN' })]);

    const columns = await prisma.client.column.findMany({
      where: { boardId },
      orderBy: [{ position: 'asc' }],
    });
    expect(columns.map((c) => [c.name, c.category])).toEqual([
      ['To Do', 'TODO'],
      ['In Progress', 'IN_PROGRESS'],
      ['Done', 'DONE'],
    ]);

    const cards = await prisma.client.card.findMany({ where: { boardId } });
    expect(cards).toHaveLength(8);
    expect(new Set(cards.map((c) => c.number))).toEqual(new Set([1, 2, 3, 4, 5, 6, 7, 8]));
    for (const column of columns) {
      expect(cards.some((c) => c.columnId === column.id)).toBe(true);
    }

    // Written through BoardTxService: version and activity match the mutations (1 create + 8 cards).
    expect(board.version).toBe(9n);
    const activity = await prisma.client.activityEvent.findMany({ where: { boardId } });
    expect(activity.filter((a) => a.type === 'card.created')).toHaveLength(8);
    expect(activity.filter((a) => a.type === 'board.created')).toHaveLength(1);
  });

  it('is idempotent: running it again changes nothing', async () => {
    const prisma = await getPrisma();
    const first = await seedDemo(prisma);
    const second = await seedDemo(prisma);

    expect(second).toEqual(first);
    expect(await prisma.client.user.count()).toBe(1);
    expect(await prisma.client.workspace.count()).toBe(1);
    expect(await prisma.client.board.count()).toBe(1);
    expect(await prisma.client.card.count()).toBe(8);
    const board = await prisma.client.board.findUniqueOrThrow({ where: { id: first.boardId } });
    expect(board.version).toBe(9n);
  });

  it('tops up missing cards after a partial run', async () => {
    const prisma = await getPrisma();
    const { boardId } = await seedDemo(prisma);
    const [doomed] = await prisma.client.card.findMany({ where: { boardId }, take: 1 });
    await prisma.client.card.delete({ where: { id: doomed!.id } });

    await seedDemo(prisma);

    const cards = await prisma.client.card.findMany({ where: { boardId } });
    expect(cards).toHaveLength(8);
    expect(cards.map((c) => c.title)).toContain(doomed!.title);
  });

  it('picks another slug when "demo" belongs to someone else', async () => {
    const prisma = await getPrisma();
    const stranger = await createUser();
    await createWorkspace({ name: 'Other', slug: 'demo', createdById: stranger.id });

    const { workspaceId } = await seedDemo(prisma);

    const workspace = await prisma.client.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
    });
    expect(workspace.name).toBe('Demo');
    expect(workspace.slug).not.toBe('demo');
    expect(workspace.slug.startsWith('demo-')).toBe(true);
  });
});
