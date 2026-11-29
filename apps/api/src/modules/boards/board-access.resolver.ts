import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  effectiveBoardRole,
  type BoardRole,
  type BoardVisibility,
  type WorkspaceRole,
} from '@kora/shared';
import {
  ResourceAccessRegistry,
  type ResourceAccess,
} from '../../common/access/resource-access.registry';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';

/** Resources that live on one board and inherit its access. */
export type BoardScopedResource = 'board' | 'column' | 'card' | 'label';

/** Fixed table per resource (never user input): the row whose `boardId` names the board. */
const CHILD_TABLE: Record<Exclude<BoardScopedResource, 'board'>, Prisma.Sql> = {
  column: Prisma.raw('"Column"'),
  card: Prisma.raw('"Card"'),
  label: Prisma.raw('"Label"'),
};

interface AccessRow {
  visibility: BoardVisibility;
  workspaceRole: WorkspaceRole | null;
  boardMemberRole: BoardRole | null;
}

/**
 * Resolves `board`, `column` and `label` (and, through `CardAccessResolver`, `card`): the
 * resource's board, then the caller's effective board role (contracts/permissions.md) from their
 * workspace role, the board's visibility and their BoardMember row, all read in one query.
 * `null` (→ 404) when the resource or its board does not exist, or the caller has no access to it
 * (not a workspace member, or a PRIVATE board they are not given). Archived boards, columns and
 * cards stay accessible. Answers are memoized per request (`scope`).
 */
@Injectable()
export class BoardAccessResolver implements OnModuleInit {
  private readonly cache = new WeakMap<object, Map<string, Promise<ResourceAccess | null>>>();

  constructor(
    private readonly registry: ResourceAccessRegistry,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    for (const resource of ['board', 'column', 'label'] as const) {
      this.registry.register(resource, (id, userId, scope) =>
        this.resolve(resource, id, userId, scope),
      );
    }
  }

  resolve(
    resource: BoardScopedResource,
    id: string,
    userId: string,
    scope?: object,
  ): Promise<ResourceAccess | null> {
    if (!scope) return this.load(resource, id, userId);
    const memo = this.cache.get(scope) ?? new Map<string, Promise<ResourceAccess | null>>();
    this.cache.set(scope, memo);
    const key = `${resource}:${id}:${userId}`;
    let access = memo.get(key);
    if (!access) {
      access = this.load(resource, id, userId);
      memo.set(key, access);
      // A failed lookup is not an answer: let a retry in the same request query again.
      access.catch(() => memo.delete(key));
    }
    return access;
  }

  private async load(
    resource: BoardScopedResource,
    id: string,
    userId: string,
  ): Promise<ResourceAccess | null> {
    const board =
      resource === 'board'
        ? Prisma.sql`SELECT * FROM "Board" WHERE "id" = ${id}::uuid`
        : Prisma.sql`SELECT b.* FROM ${CHILD_TABLE[resource]} x
            JOIN "Board" b ON b."id" = x."boardId" WHERE x."id" = ${id}::uuid`;
    const [row] = await this.prisma.client.$queryRaw<AccessRow[]>`
      SELECT b."visibility", wm."role" AS "workspaceRole", bm."role" AS "boardMemberRole"
      FROM (${board}) b
      LEFT JOIN "WorkspaceMember" wm ON wm."workspaceId" = b."workspaceId" AND wm."userId" = ${userId}::uuid
      LEFT JOIN "BoardMember" bm ON bm."boardId" = b."id" AND bm."userId" = ${userId}::uuid`;
    if (!row?.workspaceRole) return null;
    const boardRole = effectiveBoardRole({
      workspaceRole: row.workspaceRole,
      boardVisibility: row.visibility,
      boardMemberRole: row.boardMemberRole,
    });
    return boardRole ? { workspaceRole: row.workspaceRole, boardRole } : null;
  }
}

/** Registers the `card` resource: a card resolves through its board like the other resources. */
@Injectable()
export class CardAccessResolver implements OnModuleInit {
  constructor(
    private readonly registry: ResourceAccessRegistry,
    private readonly boards: BoardAccessResolver,
  ) {}

  onModuleInit(): void {
    this.registry.register('card', (id, userId, scope) => this.resolve(id, userId, scope));
  }

  resolve(cardId: string, userId: string, scope?: object): Promise<ResourceAccess | null> {
    return this.boards.resolve('card', cardId, userId, scope);
  }
}
