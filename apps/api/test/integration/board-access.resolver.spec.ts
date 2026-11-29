import { randomUUID } from 'node:crypto';
import { Controller, Get, Req } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { BoardRole, WorkspaceRole } from '@kora/shared';
import type { Request } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ResourceAccessRegistry,
  type ResourceType,
} from '../../src/common/access/resource-access.registry';
import { RequirePermission } from '../../src/common/decorators/require-permission.decorator';
import { PrismaService } from '../../src/infra/prisma/prisma.service';
import { BoardAccessResolver } from '../../src/modules/boards/board-access.resolver';
import {
  addBoardMember,
  addMember,
  createBoard,
  createCard,
  createColumn,
  createUser,
} from '../setup/factories';
import { agentFor, closeHarness, createTestApp, getPrisma, resetDb } from '../setup/test-app';

@Controller('t-boards')
class BoardProbeController {
  constructor(private readonly registry: ResourceAccessRegistry) {}

  @RequirePermission('board.view', { resource: 'board', param: 'id' })
  @Get('board/:id/view')
  boardView() {
    return { ok: true };
  }
  @RequirePermission('board.settings', { resource: 'board', param: 'id' })
  @Get('board/:id/settings')
  boardSettings() {
    return { ok: true };
  }
  @RequirePermission('board.view', { resource: 'column', param: 'id' })
  @Get('column/:id/view')
  columnView() {
    return { ok: true };
  }
  @RequirePermission('board.settings', { resource: 'column', param: 'id' })
  @Get('column/:id/settings')
  columnSettings() {
    return { ok: true };
  }
  @RequirePermission('board.view', { resource: 'card', param: 'id' })
  @Get('card/:id/view')
  cardView() {
    return { ok: true };
  }
  @RequirePermission('board.settings', { resource: 'card', param: 'id' })
  @Get('card/:id/settings')
  cardSettings() {
    return { ok: true };
  }
  @RequirePermission('board.view', { resource: 'label', param: 'id' })
  @Get('label/:id/view')
  labelView() {
    return { ok: true };
  }
  @RequirePermission('board.settings', { resource: 'label', param: 'id' })
  @Get('label/:id/settings')
  labelSettings() {
    return { ok: true };
  }

  /** Resolves the board a second time in the same request (memoized → no second query). */
  @RequirePermission('board.view', { resource: 'board', param: 'id' })
  @Get('board/:id/again')
  async again(@Req() req: Request) {
    return this.registry.resolve('board', req.params.id as string, req.user!.id, req);
  }
}

const RESOURCES = ['board', 'column', 'card', 'label'] as const;

describe('Board, column, card and label access resolvers', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createTestApp({ controllers: [BoardProbeController] });
  });
  beforeEach(resetDb);
  afterAll(closeHarness);

  /** A board with one column, one card and one label; ids per resource type. */
  async function boardWithChildren(visibility: 'PRIVATE' | 'WORKSPACE' = 'PRIVATE') {
    const prisma = await getPrisma();
    const board = await createBoard({ visibility });
    const column = await createColumn(board.id);
    const card = await createCard(column.id);
    const label = await prisma.client.label.create({
      data: { boardId: board.id, name: 'Bug', color: 'red' },
    });
    const ids: Record<(typeof RESOURCES)[number], string> = {
      board: board.id,
      column: column.id,
      card: card.id,
      label: label.id,
    };
    return { board, ids };
  }

  async function userWith(
    workspaceId: string,
    boardId: string,
    workspaceRole: WorkspaceRole | null,
    boardMemberRole: BoardRole | null,
  ) {
    const user = await createUser();
    if (workspaceRole) await addMember(workspaceId, user.id, workspaceRole);
    if (boardMemberRole) await addBoardMember(boardId, user.id, boardMemberRole);
    return user;
  }

  // [workspace role, visibility, BoardMember role, expected effective role]
  const CASES: [
    WorkspaceRole | null,
    'PRIVATE' | 'WORKSPACE',
    BoardRole | null,
    BoardRole | null,
  ][] = [
    ['OWNER', 'PRIVATE', null, 'ADMIN'],
    ['ADMIN', 'PRIVATE', null, 'ADMIN'],
    ['ADMIN', 'PRIVATE', 'VIEWER', 'ADMIN'],
    ['MEMBER', 'PRIVATE', null, null],
    ['MEMBER', 'PRIVATE', 'VIEWER', 'VIEWER'],
    ['MEMBER', 'PRIVATE', 'ADMIN', 'ADMIN'],
    ['MEMBER', 'WORKSPACE', null, 'MEMBER'],
    ['MEMBER', 'WORKSPACE', 'ADMIN', 'ADMIN'],
    ['MEMBER', 'WORKSPACE', 'VIEWER', 'VIEWER'],
    ['VIEWER', 'PRIVATE', null, null],
    ['VIEWER', 'PRIVATE', 'ADMIN', 'VIEWER'],
    ['VIEWER', 'WORKSPACE', null, 'VIEWER'],
    ['VIEWER', 'WORKSPACE', 'MEMBER', 'VIEWER'],
    [null, 'WORKSPACE', null, null],
    [null, 'PRIVATE', 'ADMIN', null],
  ];

  it.each(CASES)(
    'workspace %s, %s board, BoardMember %s → %s on every resource type',
    async (workspaceRole, visibility, boardMemberRole, expected) => {
      const { board, ids } = await boardWithChildren(visibility);
      const user = await userWith(board.workspaceId, board.id, workspaceRole, boardMemberRole);
      const registry = app.get(ResourceAccessRegistry);
      for (const resource of RESOURCES) {
        const access = await registry.resolve(resource, ids[resource], user.id);
        expect(access, resource).toEqual(
          expected === null ? null : { workspaceRole, boardRole: expected },
        );
      }
    },
  );

  it.each(RESOURCES)('guards %s routes: 200 / 403 / 404 by effective role', async (resource) => {
    const { board, ids } = await boardWithChildren('PRIVATE');
    const admin = await userWith(board.workspaceId, board.id, 'MEMBER', 'ADMIN');
    const viewer = await userWith(board.workspaceId, board.id, 'MEMBER', 'VIEWER');
    const outsider = await userWith(board.workspaceId, board.id, 'MEMBER', null);
    const base = `/api/v1/t-boards/${resource}/${ids[resource]}`;

    const adminAgent = await agentFor(admin);
    expect((await adminAgent.get(`${base}/view`)).status).toBe(200);
    expect((await adminAgent.get(`${base}/settings`)).status).toBe(200);

    const viewerAgent = await agentFor(viewer);
    expect((await viewerAgent.get(`${base}/view`)).status).toBe(200);
    expect((await viewerAgent.get(`${base}/settings`)).status).toBe(403);

    const outsiderAgent = await agentFor(outsider);
    expect((await outsiderAgent.get(`${base}/view`)).status).toBe(404);
    expect((await adminAgent.get(`/api/v1/t-boards/${resource}/${randomUUID()}/view`)).status).toBe(
      404,
    );
  });

  it('resolves a resource to its own board, not another board of the user', async () => {
    const mine = await boardWithChildren('PRIVATE');
    const theirs = await boardWithChildren('PRIVATE');
    const user = await userWith(mine.board.workspaceId, mine.board.id, 'MEMBER', 'ADMIN');
    await addMember(theirs.board.workspaceId, user.id, 'MEMBER');
    const registry = app.get(ResourceAccessRegistry);
    for (const resource of RESOURCES) {
      expect(await registry.resolve(resource, theirs.ids[resource], user.id), resource).toBeNull();
    }
  });

  it('archived boards, columns and cards stay accessible to their members', async () => {
    const prisma = await getPrisma();
    const { board, ids } = await boardWithChildren('WORKSPACE');
    const user = await userWith(board.workspaceId, board.id, 'MEMBER', null);
    const archivedAt = new Date();
    await prisma.client.board.update({ where: { id: board.id }, data: { archivedAt } });
    await prisma.client.column.update({ where: { id: ids.column }, data: { archivedAt } });
    await prisma.client.card.update({ where: { id: ids.card }, data: { archivedAt } });
    const registry = app.get(ResourceAccessRegistry);
    for (const resource of RESOURCES) {
      expect(await registry.resolve(resource, ids[resource], user.id), resource).toEqual({
        workspaceRole: 'MEMBER',
        boardRole: 'MEMBER',
      });
    }
  });

  it('a deleted board resolves to null for every resource type', async () => {
    const prisma = await getPrisma();
    const { board, ids } = await boardWithChildren('WORKSPACE');
    const user = await userWith(board.workspaceId, board.id, 'OWNER', null);
    await prisma.client.board.delete({ where: { id: board.id } });
    const registry = app.get(ResourceAccessRegistry);
    for (const resource of RESOURCES) {
      expect(await registry.resolve(resource, ids[resource], user.id), resource).toBeNull();
    }
  });

  describe('per-request cache', () => {
    function countQueries() {
      const client = app.get(PrismaService).client;
      return vi.spyOn(client, '$queryRaw');
    }

    it('resolves a board once per request, again on the next request', async () => {
      const { board } = await boardWithChildren('PRIVATE');
      const user = await userWith(board.workspaceId, board.id, 'MEMBER', 'MEMBER');
      const agent = await agentFor(user);
      const spy = countQueries();
      try {
        const res = await agent.get(`/api/v1/t-boards/board/${board.id}/again`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ workspaceRole: 'MEMBER', boardRole: 'MEMBER' });
        expect(spy).toHaveBeenCalledTimes(1);

        // A new request does not see the previous request's answer.
        await (
          await getPrisma()
        ).client.boardMember.update({
          where: { boardId_userId: { boardId: board.id, userId: user.id } },
          data: { role: 'VIEWER' },
        });
        const next = await agent.get(`/api/v1/t-boards/board/${board.id}/again`);
        expect(next.body).toEqual({ workspaceRole: 'MEMBER', boardRole: 'VIEWER' });
        expect(spy).toHaveBeenCalledTimes(2);
      } finally {
        spy.mockRestore();
      }
    });

    it('keys the cache by resource, id and user', async () => {
      const { board, ids } = await boardWithChildren('PRIVATE');
      const a = await userWith(board.workspaceId, board.id, 'MEMBER', 'ADMIN');
      const b = await userWith(board.workspaceId, board.id, 'MEMBER', null);
      const resolver = app.get(BoardAccessResolver);
      const scope = {};
      expect(await resolver.resolve('board', board.id, a.id, scope)).toMatchObject({
        boardRole: 'ADMIN',
      });
      expect(await resolver.resolve('board', board.id, b.id, scope)).toBeNull();
      expect(await resolver.resolve('card', ids.card, a.id, scope)).toMatchObject({
        boardRole: 'ADMIN',
      });
      // The registry hands the same scope through to the resolver.
      const spy = countQueries();
      try {
        const registry = app.get(ResourceAccessRegistry);
        for (const resource of ['board', 'card'] as ResourceType[]) {
          await registry.resolve(resource, ids[resource as 'board' | 'card'], a.id, scope);
        }
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });
});
