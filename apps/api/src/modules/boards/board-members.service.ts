import { Injectable } from '@nestjs/common';
import {
  effectiveBoardRole,
  ErrorCode,
  uuid,
  type BoardMemberDto,
  type BoardMemberInput,
  type WorkspaceRole,
} from '@kora/shared';
import { DomainError } from '../../common/errors/domain-error';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { BoardTxService, type BoardTxResult } from './board-tx.service';

const notFound = () => new DomainError(ErrorCode.NOT_FOUND, 404);
const notWorkspaceMember = () =>
  new DomainError(ErrorCode.VALIDATION, 422, {
    fieldErrors: { userId: ['NOT_WORKSPACE_MEMBER'] },
  });
const aboveCeiling = () =>
  new DomainError(ErrorCode.VALIDATION, 422, { fieldErrors: { role: ['ROLE_ABOVE_CEILING'] } });

const byName = (a: BoardMemberDto, b: BoardMemberDto) =>
  a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId);

/** The target's workspace membership, read under the locks `setRole` takes before the Board. */
interface LockedTarget {
  role: WorkspaceRole;
  name: string;
  avatarUrl: string | null;
}

/**
 * Board members (contracts/rest-api.md `/boards/:bid/members[/:uid]`, FR-014). Explicit roles are
 * BoardMember rows; workspace Owners and Admins are board ADMIN everywhere (`implicit` when they
 * have no row). Every change runs through BoardTxService.
 */
@Injectable()
export class BoardMembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly boardTx: BoardTxService,
  ) {}

  /**
   * The board's members with their effective role, sorted by name: every active workspace member
   * with a BoardMember row, plus the workspace Owners and Admins without one (`implicit: true`).
   * `db`: the transaction of a caller that reads more in the same snapshot.
   */
  async list(
    boardId: string,
    db: Prisma.TransactionClient = this.prisma.client,
  ): Promise<BoardMemberDto[]> {
    const board = await db.board.findUnique({
      where: { id: boardId },
      select: {
        workspaceId: true,
        visibility: true,
        members: { select: { userId: true, role: true } },
      },
    });
    if (!board) throw notFound();
    const explicit = new Map(board.members.map((m) => [m.userId, m.role]));
    const members = await db.workspaceMember.findMany({
      where: {
        workspaceId: board.workspaceId,
        user: { deletedAt: null },
        OR: [{ role: { in: ['OWNER', 'ADMIN'] } }, { userId: { in: [...explicit.keys()] } }],
      },
      select: { role: true, user: { select: { id: true, name: true, avatarUrl: true } } },
    });
    return members
      .flatMap(({ role: workspaceRole, user }) => {
        const boardMemberRole = explicit.get(user.id) ?? null;
        const role = effectiveBoardRole({
          workspaceRole,
          boardVisibility: board.visibility,
          boardMemberRole,
        });
        if (!role) return [];
        const dto: BoardMemberDto = {
          userId: user.id,
          name: user.name,
          avatarUrl: user.avatarUrl,
          role,
          implicit: boardMemberRole === null,
        };
        return [dto];
      })
      .sort(byName);
  }

  /**
   * Gives `targetId` an explicit board role. The target must be an active member of the board's
   * workspace (else 422 `userId: NOT_WORKSPACE_MEMBER`) and the role within the ceiling of their
   * workspace role (contracts/permissions.md "Role ceiling"; a Viewer gets at most VIEWER, else
   * 422 `role: ROLE_ABOVE_CEILING`).
   *
   * Lock order (`member-locks.ts`): the target's User row `FOR KEY SHARE` and their
   * WorkspaceMember row `FOR SHARE` before the Board row, so a concurrent removal, role change or
   * account deletion either commits first (and is seen) or waits for this insert, and then
   * deletes the new row with the membership.
   */
  async setRole(
    boardId: string,
    actorId: string,
    clientMutationId: string | null,
    targetId: string,
    { role }: BoardMemberInput,
  ): Promise<BoardTxResult<BoardMemberDto>> {
    if (!uuid.safeParse(targetId).success) throw notWorkspaceMember();
    const board = await this.prisma.client.board.findUnique({
      where: { id: boardId },
      select: { workspaceId: true },
    });
    if (!board) throw notFound();
    let target: LockedTarget | null = null;
    const beforeBoardLock = async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${targetId}::uuid FOR KEY SHARE`;
      const [row] = await tx.$queryRaw<(LockedTarget & { deletedAt: Date | null })[]>`
        SELECT wm."role"::text AS "role", u."name", u."avatarUrl", u."deletedAt"
        FROM "WorkspaceMember" wm JOIN "User" u ON u."id" = wm."userId"
        WHERE wm."workspaceId" = ${board.workspaceId}::uuid AND wm."userId" = ${targetId}::uuid
        FOR SHARE OF wm`;
      target = row && !row.deletedAt ? row : null;
    };
    return this.boardTx.run(
      boardId,
      actorId,
      clientMutationId,
      async (tx) => {
        const member = target as LockedTarget | null;
        if (!member) throw notWorkspaceMember();
        if (member.role === 'VIEWER' && role !== 'VIEWER') throw aboveCeiling();
        const key = { boardId_userId: { boardId, userId: targetId } };
        const previous = await tx.boardMember.findUnique({ where: key, select: { role: true } });
        await tx.boardMember.upsert({
          where: key,
          create: { boardId, userId: targetId, role },
          update: { role },
        });
        const { visibility } = await tx.board.findUniqueOrThrow({
          where: { id: boardId },
          select: { visibility: true },
        });
        const effective = effectiveBoardRole({
          workspaceRole: member.role,
          boardVisibility: visibility,
          boardMemberRole: role,
        });
        const dto: BoardMemberDto = {
          userId: targetId,
          name: member.name,
          avatarUrl: member.avatarUrl,
          role: effective ?? role,
          implicit: false,
        };
        return {
          result: dto,
          activity: [
            {
              type: 'board.member_updated',
              data: { userId: targetId, role, previousRole: previous?.role ?? null },
            },
          ],
          events: [{ type: 'member.changed', payload: { userId: targetId, role: dto.role } }],
        };
      },
      { operation: 'boards.members.set', beforeBoardLock },
    );
  }

  /**
   * Deletes `targetId`'s BoardMember row (404 when there is none). The `member.changed` event
   * carries the role they keep without it (implicit access), or null when they lose the board.
   *
   * The actor's User row is taken `FOR KEY SHARE` before the Board (`beforeBoardLock`): the
   * activity insert takes it anyway, and taking it only after deleting the row would deadlock with
   * the actor's own `DELETE /me`, which holds that User row while it deletes their board roles.
   */
  async remove(
    boardId: string,
    actorId: string,
    clientMutationId: string | null,
    targetId: string,
  ): Promise<BoardTxResult<Record<string, never>>> {
    if (!uuid.safeParse(targetId).success) throw notFound();
    return this.boardTx.run(
      boardId,
      actorId,
      clientMutationId,
      async (tx) => {
        const removed = await tx.boardMember.findUnique({
          where: { boardId_userId: { boardId, userId: targetId } },
          select: { role: true, board: { select: { workspaceId: true, visibility: true } } },
        });
        if (!removed) throw notFound();
        await tx.boardMember.delete({
          where: { boardId_userId: { boardId, userId: targetId } },
        });
        const membership = await tx.workspaceMember.findUnique({
          where: {
            workspaceId_userId: { workspaceId: removed.board.workspaceId, userId: targetId },
          },
          select: { role: true },
        });
        const role = membership
          ? effectiveBoardRole({
              workspaceRole: membership.role,
              boardVisibility: removed.board.visibility,
              boardMemberRole: null,
            })
          : null;
        return {
          result: {},
          activity: [
            {
              type: 'board.member_removed',
              data: { userId: targetId, previousRole: removed.role },
            },
          ],
          events: [{ type: 'member.changed', payload: { userId: targetId, role } }],
        };
      },
      {
        operation: 'boards.members.remove',
        beforeBoardLock: async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${actorId}::uuid FOR KEY SHARE`;
        },
      },
    );
  }
}
