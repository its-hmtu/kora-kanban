import { Inject, Injectable } from '@nestjs/common';
import {
  boardEventEnvelope,
  effectiveBoardRole,
  ErrorCode,
  hasWorkspacePermission,
  rebalance,
  type BoardArchiveItems,
  type BoardDto,
  type BoardRole,
  type BoardSnapshot,
  type BoardVisibility,
  type CreateBoardInput,
  type DeleteBoardInput,
  type UpdateBoardInput,
  type WorkspaceRole,
} from '@kora/shared';
import { DomainError } from '../../common/errors/domain-error';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { CLOCK, type Clock } from '../auth/session.service';
import {
  POSITION_ORDER,
  toArchivedCardDto,
  toArchivedColumnDto,
  toBoardDto,
  toCardSummary,
  toColumnDto,
  toLabelDto,
} from './board-dto';
import { BoardMembersService } from './board-members.service';
import { BOARD_EVENT_TOPIC, BoardTxService, type BoardTxResult } from './board-tx.service';

const notFound = () => new DomainError(ErrorCode.NOT_FOUND, 404);
const forbidden = () => new DomainError(ErrorCode.FORBIDDEN, 403);
const conflict = () => new DomainError(ErrorCode.CONFLICT, 409);

/** `template: 'default'` (FR-020). */
const DEFAULT_COLUMNS = [
  { name: 'To Do', category: 'TODO' },
  { name: 'In Progress', category: 'IN_PROGRESS' },
  { name: 'Done', category: 'DONE' },
] as const;

const byName = (a: BoardDto, b: BoardDto) =>
  a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/** Boards (contracts/rest-api.md "Boards, columns, labels": `/workspaces/:wid/boards`, `/boards/:bid`). */
@Injectable()
export class BoardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly boardTx: BoardTxService,
    private readonly members: BoardMembersService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * The workspace's boards `userId` can access (effective board role not null), sorted by name:
   * the non-archived ones, or with `archived` the archived ones.
   */
  async list(workspaceId: string, userId: string, archived: boolean): Promise<BoardDto[]> {
    const membership = await this.prisma.client.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { role: true },
    });
    if (!membership) throw notFound();
    const boards = await this.prisma.client.board.findMany({
      where: { workspaceId, archivedAt: archived ? { not: null } : null },
      include: { members: { where: { userId }, select: { role: true } } },
    });
    return boards
      .filter(({ visibility, members }) =>
        effectiveBoardRole({
          workspaceRole: membership.role,
          boardVisibility: visibility,
          boardMemberRole: members[0]?.role ?? null,
        }),
      )
      .map(toBoardDto)
      .sort(byName);
  }

  /**
   * Creates the board with the creator as its ADMIN (and, for `template: 'default'`, To Do /
   * In Progress / Done) in one BoardTxService transaction: version 1, one `board.created`.
   *
   * The permission guard checked "Create boards" before the transaction; inside it, after the
   * creator's User row (`FOR KEY SHARE`, taken by BoardTxService), the workspace row
   * (`FOR KEY SHARE`) and their WorkspaceMember row (`FOR SHARE`) are locked (`member-locks.ts`) and the
   * permission is checked again, so a concurrent removal, demotion or workspace deletion either
   * commits first (→ 404 / 403) or waits for the new board and its BoardMember row.
   */
  create(
    workspaceId: string,
    userId: string,
    clientMutationId: string | null,
    { name, visibility, template }: CreateBoardInput,
  ): Promise<BoardTxResult<BoardDto>> {
    return this.boardTx.create(
      userId,
      clientMutationId,
      async (tx) => {
        await this.lockCreator(tx, workspaceId, userId);
        const board = await tx.board.create({
          data: {
            workspaceId,
            name,
            visibility,
            createdById: userId,
            updatedById: userId,
            members: { create: { userId, role: 'ADMIN' } },
          },
        });
        if (template === 'default') {
          const positions = rebalance(DEFAULT_COLUMNS.length);
          await tx.column.createMany({
            data: DEFAULT_COLUMNS.map((column, i) => ({
              ...column,
              boardId: board.id,
              position: positions[i]!,
              createdById: userId,
              updatedById: userId,
            })),
          });
        }
        return {
          boardId: board.id,
          result: toBoardDto(board),
          activity: [{ type: 'board.created', data: { name, visibility, template } }],
          events: [],
        };
      },
      { operation: 'boards.create', status: 201 },
    );
  }

  private async lockCreator(tx: Prisma.TransactionClient, workspaceId: string, userId: string) {
    await tx.$queryRaw`SELECT 1 FROM "Workspace" WHERE "id" = ${workspaceId}::uuid FOR KEY SHARE`;
    const [member] = await tx.$queryRaw<{ role: WorkspaceRole }[]>`
      SELECT "role"::text AS "role" FROM "WorkspaceMember"
      WHERE "workspaceId" = ${workspaceId}::uuid AND "userId" = ${userId}::uuid
      FOR SHARE`;
    if (!member) throw notFound();
    if (!hasWorkspacePermission(member.role, 'workspace.boards.create')) throw forbidden();
  }

  /**
   * `GET /boards/:bid`: the board with its non-archived columns and cards, ordered by position.
   * Read in one REPEATABLE READ transaction, so the rows and `boardVersion` match: a client that
   * applies the events after that version misses no change and sees none twice.
   */
  snapshot(boardId: string, userId: string): Promise<BoardSnapshot> {
    return this.prisma.client.$transaction(
      async (tx) => {
        // One query at a time: a transaction runs on one connection (no `include`, which Prisma
        // may send concurrently).
        const board = await tx.board.findUnique({ where: { id: boardId } });
        if (!board) throw notFound();
        const live = { boardId, archivedAt: null };
        const columns = await tx.column.findMany({ where: live, orderBy: POSITION_ORDER });
        const cards = await tx.card.findMany({ where: live, orderBy: POSITION_ORDER });
        const labels = await tx.label.findMany({ where: { boardId } });
        const myRole = await this.roleOf(tx, board, userId);
        return {
          board: toBoardDto(board),
          columns: columns.map(toColumnDto),
          labels: labels.map(toLabelDto).sort((a, b) => a.name.localeCompare(b.name)),
          members: await this.members.list(boardId, tx),
          cards: cards.map(toCardSummary),
          boardVersion: board.version.toString(),
          myRole,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /** The caller's effective role; the permission guard has already granted them access. */
  private async roleOf(
    tx: Prisma.TransactionClient,
    {
      id,
      workspaceId,
      visibility,
    }: { id: string; workspaceId: string; visibility: BoardVisibility },
    userId: string,
  ): Promise<BoardRole> {
    const workspaceMember = await tx.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { role: true },
    });
    const boardMember = await tx.boardMember.findUnique({
      where: { boardId_userId: { boardId: id, userId } },
      select: { role: true },
    });
    const role = effectiveBoardRole({
      workspaceRole: workspaceMember?.role ?? null,
      boardVisibility: visibility,
      boardMemberRole: boardMember?.role ?? null,
    });
    // Access was revoked between the guard and this read.
    if (!role) throw notFound();
    return role;
  }

  /** Name and/or visibility; `board.updated` with the changed fields. */
  update(
    boardId: string,
    actorId: string,
    clientMutationId: string | null,
    input: UpdateBoardInput,
  ): Promise<BoardTxResult<BoardDto>> {
    return this.boardTx.run(
      boardId,
      actorId,
      clientMutationId,
      async (tx) => {
        const before = await tx.board.findUniqueOrThrow({ where: { id: boardId } });
        const board = await tx.board.update({ where: { id: boardId }, data: input });
        const changed = (['name', 'visibility'] as const).filter(
          (field) => input[field] !== undefined && before[field] !== board[field],
        );
        return {
          result: toBoardDto(board),
          activity: [
            {
              type: 'board.updated',
              data: Object.fromEntries(
                changed.map((field) => [field, { from: before[field], to: board[field] }]),
              ),
            },
          ],
          events: [
            {
              type: 'board.updated',
              payload: Object.fromEntries(changed.map((field) => [field, board[field]])),
            },
          ],
          touched: { boards: [boardId] },
        };
      },
      { operation: 'boards.update' },
    );
  }

  /** Archives the board (409 when it already is); viewers close it on `board.archived`. */
  archive(
    boardId: string,
    actorId: string,
    clientMutationId: string | null,
  ): Promise<BoardTxResult<BoardDto>> {
    return this.boardTx.run(
      boardId,
      actorId,
      clientMutationId,
      async (tx) => {
        const current = await tx.board.findUniqueOrThrow({ where: { id: boardId } });
        if (current.archivedAt) throw conflict();
        const board = await tx.board.update({
          where: { id: boardId },
          data: { archivedAt: this.clock.now(), archivedById: actorId },
        });
        return {
          result: toBoardDto(board),
          activity: [{ type: 'board.archived', data: {} }],
          events: [{ type: 'board.archived', payload: {} }],
          touched: { boards: [boardId] },
        };
      },
      { operation: 'boards.archive', allowArchived: true },
    );
  }

  /** Restores an archived board (409 when it is not archived); announced as `board.updated`. */
  restore(
    boardId: string,
    actorId: string,
    clientMutationId: string | null,
  ): Promise<BoardTxResult<BoardDto>> {
    return this.boardTx.run(
      boardId,
      actorId,
      clientMutationId,
      async (tx) => {
        const current = await tx.board.findUniqueOrThrow({ where: { id: boardId } });
        if (!current.archivedAt) throw conflict();
        const board = await tx.board.update({
          where: { id: boardId },
          data: { archivedAt: null, archivedById: null },
        });
        return {
          result: toBoardDto(board),
          activity: [{ type: 'board.restored', data: {} }],
          events: [{ type: 'board.updated', payload: { archivedAt: null } }],
          touched: { boards: [boardId] },
        };
      },
      { operation: 'boards.restore', allowArchived: true },
    );
  }

  /**
   * Hard delete (columns, cards, labels, members and history cascade) once `confirm` equals the
   * current name exactly, else 422 `confirm: CONFIRM_MISMATCH`. Outside BoardTxService (its `fn`
   * must not delete the Board row) and without an ActivityEvent, which would be deleted with the
   * board (ledger ruling); the Board row is locked first like any board mutation. A
   * `board.deleted` outbox event (no FK, it outlives the board) at the next version tells viewers.
   * Nothing is stored for a replay (no clientMutationId): a retried delete answers 404.
   */
  async delete(boardId: string, actorId: string, { confirm }: DeleteBoardInput): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const [board] = await tx.$queryRaw<{ name: string; version: bigint }[]>`
        SELECT "name", "version" FROM "Board" WHERE "id" = ${boardId}::uuid FOR UPDATE`;
      if (!board) throw notFound();
      if (board.name !== confirm) {
        throw new DomainError(ErrorCode.VALIDATION, 422, {
          fieldErrors: { confirm: ['CONFIRM_MISMATCH'] },
        });
      }
      await tx.board.delete({ where: { id: boardId } });
      const version = board.version + 1n;
      await tx.outboxEvent.create({
        data: {
          boardId,
          topic: BOARD_EVENT_TOPIC,
          boardVersion: version,
          payload: boardEventEnvelope.parse({
            boardId,
            boardVersion: version.toString(),
            type: 'board.deleted',
            actorId,
            clientMutationId: null,
            at: this.clock.now().toISOString(),
            payload: {},
          }) as Prisma.InputJsonValue,
        },
      });
    });
  }

  /** Archived columns and cards (a column's cards are archived with it), newest first. */
  async archiveItems(boardId: string): Promise<BoardArchiveItems> {
    const archived = { archivedAt: { not: null } } as const;
    const newestFirst = [{ archivedAt: 'desc' }, { id: 'asc' }] as const;
    const [columns, cards] = await Promise.all([
      this.prisma.client.column.findMany({
        where: { boardId, ...archived },
        orderBy: [...newestFirst],
      }),
      this.prisma.client.card.findMany({
        where: { boardId, ...archived },
        orderBy: [...newestFirst],
      }),
    ]);
    return {
      columns: columns.map((c) => toArchivedColumnDto({ ...c, archivedAt: c.archivedAt! })),
      cards: cards.map((c) => toArchivedCardDto({ ...c, archivedAt: c.archivedAt! })),
    };
  }
}
