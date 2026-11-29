import { Inject, Injectable } from '@nestjs/common';
import {
  ErrorCode,
  type ArchivedColumnDto,
  type ColumnDto,
  type CreateColumnInput,
  type UpdateColumnInput,
} from '@kora/shared';
import { DomainError } from '../../common/errors/domain-error';
import type { Column, Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { CLOCK, type Clock } from '../auth/session.service';
import { POSITION_ORDER, toArchivedColumnDto, toColumnDto } from '../boards/board-dto';
import { BoardTxService, type BoardTxResult } from '../boards/board-tx.service';
import { freePosition, neighbourIndex, positionAfter } from '../boards/positions';

type Tx = Prisma.TransactionClient;

const notFound = () => new DomainError(ErrorCode.NOT_FOUND, 404);
const conflict = () => new DomainError(ErrorCode.CONFLICT, 409);

const liveColumns = (tx: Tx, boardId: string) =>
  tx.column.findMany({ where: { boardId, archivedAt: null }, orderBy: POSITION_ORDER });

/**
 * Columns (contracts/rest-api.md "Boards, columns, labels"), every change through BoardTxService:
 * one `column.*` activity and one `column.*` event per mutation (a reorder is the `column.moved`
 * activity, announced as `column.updated`: realtime-events.md has no `column.moved`).
 */
@Injectable()
export class ColumnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly boardTx: BoardTxService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Appended after the last live column, or right after `afterColumnId` (else 422). */
  create(
    boardId: string,
    actorId: string,
    clientMutationId: string | null,
    { name, afterColumnId }: CreateColumnInput,
  ): Promise<BoardTxResult<ColumnDto>> {
    return this.boardTx.run(
      boardId,
      actorId,
      clientMutationId,
      async (tx) => {
        const columns = await liveColumns(tx, boardId);
        const after =
          afterColumnId === undefined
            ? columns.length - 1
            : neighbourIndex(columns, afterColumnId, 'afterColumnId');
        const column = await tx.column.create({
          data: {
            boardId,
            name,
            position: positionAfter(columns, after),
            category: 'TODO',
            createdById: actorId,
            updatedById: actorId,
          },
        });
        const dto = toColumnDto(column);
        return {
          result: dto,
          activity: [{ type: 'column.created', data: { columnId: column.id, name } }],
          events: [{ type: 'column.created', payload: dto }],
        };
      },
      { operation: 'columns.create', status: 201 },
    );
  }

  /**
   * Rename, recategorize and/or reorder a live column (archived → 409). A reorder places it between
   * the named live neighbours: `afterColumnId` null is the front, `beforeColumnId` null the end;
   * an unknown neighbour is 422, and two that are no longer adjacent (a stale view) 409.
   */
  async update(
    columnId: string,
    actorId: string,
    clientMutationId: string | null,
    { name, category, afterColumnId, beforeColumnId }: UpdateColumnInput,
  ): Promise<BoardTxResult<ColumnDto>> {
    return this.boardTx.run(
      await this.boardOf(columnId),
      actorId,
      clientMutationId,
      async (tx) => {
        const before = await this.liveColumn(tx, columnId);
        let position = before.position;
        if (afterColumnId !== undefined || beforeColumnId !== undefined) {
          const others = (await liveColumns(tx, before.boardId)).filter((c) => c.id !== columnId);
          position = positionAfter(others, this.slot(others, afterColumnId, beforeColumnId));
        }
        const column = await tx.column.update({
          where: { id: columnId },
          data: { name, category, position },
        });
        const changes = Object.fromEntries(
          (['name', 'category', 'position'] as const)
            .filter((field) => before[field] !== column[field])
            .map((field) => [field, { from: before[field], to: column[field] }]),
        );
        const moved = Object.keys(changes).length === 1 && 'position' in changes;
        const dto = toColumnDto(column);
        return {
          result: dto,
          activity: [
            {
              type: moved ? 'column.moved' : 'column.updated',
              data: { columnId, name: column.name, changes },
            },
          ],
          events: [{ type: 'column.updated', payload: dto }],
          touched: { columns: [columnId] },
        };
      },
      { operation: 'columns.update' },
    );
  }

  /** The index in `others` the column goes right after (-1 = front). */
  private slot(
    others: readonly Column[],
    afterColumnId: string | null | undefined,
    beforeColumnId: string | null | undefined,
  ): number {
    const after =
      afterColumnId === undefined
        ? undefined
        : afterColumnId === null
          ? -1
          : neighbourIndex(others, afterColumnId, 'afterColumnId');
    const beforeIndex =
      beforeColumnId === undefined
        ? undefined
        : beforeColumnId === null
          ? others.length
          : neighbourIndex(others, beforeColumnId, 'beforeColumnId');
    if (after === undefined) return beforeIndex! - 1;
    if (beforeIndex !== undefined && beforeIndex !== after + 1) throw conflict();
    return after;
  }

  /**
   * Archives a live column (else 409) and its live cards with the same `archivedAt`, so a restore
   * brings back exactly those cards (one archived earlier on its own stays archived).
   */
  async archive(
    columnId: string,
    actorId: string,
    clientMutationId: string | null,
  ): Promise<BoardTxResult<ArchivedColumnDto>> {
    return this.boardTx.run(
      await this.boardOf(columnId),
      actorId,
      clientMutationId,
      async (tx) => {
        await this.liveColumn(tx, columnId);
        const archivedAt = this.clock.now();
        const archived = { archivedAt, archivedById: actorId };
        const cards = await tx.card.findMany({
          where: { columnId, archivedAt: null },
          select: { id: true },
          orderBy: POSITION_ORDER,
        });
        const cardIds = cards.map((card) => card.id);
        await tx.card.updateMany({ where: { id: { in: cardIds } }, data: archived });
        const column = await tx.column.update({ where: { id: columnId }, data: archived });
        return {
          result: toArchivedColumnDto({ ...column, archivedAt }),
          activity: [{ type: 'column.archived', data: { columnId, name: column.name, cardIds } }],
          events: [{ type: 'column.archived', payload: toColumnDto(column) }],
          touched: { columns: [columnId], cards: cardIds },
        };
      },
      { operation: 'columns.archive' },
    );
  }

  /**
   * Restores an archived column (else 409) with the cards archived with it, at its old position
   * unless a live column has taken that key meanwhile (then at the end).
   */
  async restore(
    columnId: string,
    actorId: string,
    clientMutationId: string | null,
  ): Promise<BoardTxResult<ColumnDto & { archivedAt: null }>> {
    return this.boardTx.run(
      await this.boardOf(columnId),
      actorId,
      clientMutationId,
      async (tx) => {
        const current = await tx.column.findUnique({ where: { id: columnId } });
        if (!current) throw notFound();
        if (!current.archivedAt) throw conflict();
        const cards = await tx.card.findMany({
          where: { columnId, archivedAt: current.archivedAt },
          select: { id: true },
          orderBy: POSITION_ORDER,
        });
        const cardIds = cards.map((card) => card.id);
        const restored = { archivedAt: null, archivedById: null };
        await tx.card.updateMany({ where: { id: { in: cardIds } }, data: restored });
        const position = freePosition(await liveColumns(tx, current.boardId), current.position);
        const column = await tx.column.update({
          where: { id: columnId },
          data: { ...restored, position },
        });
        const dto = toColumnDto(column);
        return {
          result: { ...dto, archivedAt: null },
          activity: [{ type: 'column.restored', data: { columnId, name: column.name, cardIds } }],
          events: [{ type: 'column.restored', payload: dto }],
          touched: { columns: [columnId], cards: cardIds },
        };
      },
      { operation: 'columns.restore' },
    );
  }

  /** The column's board (a column never changes boards), or 404. */
  private async boardOf(columnId: string): Promise<string> {
    const column = await this.prisma.client.column.findUnique({
      where: { id: columnId },
      select: { boardId: true },
    });
    if (!column) throw notFound();
    return column.boardId;
  }

  /** The column, read under the board lock: 404 when gone, 409 when archived. */
  private async liveColumn(tx: Tx, columnId: string): Promise<Column> {
    const column = await tx.column.findUnique({ where: { id: columnId } });
    if (!column) throw notFound();
    if (column.archivedAt) throw conflict();
    return column;
  }
}
