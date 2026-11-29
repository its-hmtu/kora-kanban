import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ErrorCode, needsRebalance, type MoveCardInput, type MoveCardResult } from '@kora/shared';
import type { Queue } from 'bullmq';
import { DomainError } from '../../common/errors/domain-error';
import type { Card } from '../../generated/prisma/client';
import { MAINTENANCE_QUEUE } from '../../infra/maintenance/maintenance.processor';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { CLOCK, type Clock } from '../auth/session.service';
import { POSITION_ORDER } from '../boards/board-dto';
import { BoardTxService, type BoardTxResult } from '../boards/board-tx.service';
import { neighbourIndex, positionAfter } from '../boards/positions';
import {
  REBALANCE_COLUMN_JOB,
  rebalanceJobId,
  type RebalanceColumnJob,
} from './rebalance.processor';

const notFound = () => new DomainError(ErrorCode.NOT_FOUND, 404);
const conflict = () => new DomainError(ErrorCode.CONFLICT, 409);

/**
 * `POST /cards/:id/move` (FR-023, FR-024): one BoardTxService mutation per move. Under the board
 * lock the card row is locked `FOR UPDATE` and the target column re-read, so a column archived
 * while the card was dragged into it answers 409, and the neighbours are those of the column as it
 * is now. Concurrent moves of one board run one at a time (SC-004).
 */
@Injectable()
export class CardMoveService {
  private readonly logger = new Logger(CardMoveService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly boardTx: BoardTxService,
    @Inject(CLOCK) private readonly clock: Clock,
    @InjectQueue(MAINTENANCE_QUEUE) private readonly maintenance: Queue<RebalanceColumnJob>,
  ) {}

  /**
   * Moves a live card (archived → 409) into a live column of its board (another board or unknown →
   * 422 `toColumnId: NOT_FOUND`; archived → 409), between `afterCardId` and `beforeCardId`: live
   * cards of the target column other than the card itself (else 422 `{field}: NOT_FOUND`). Neither
   * → the end of the column; one → right after / before it; both no longer adjacent (a stale
   * client) → right after `afterCardId`. `completedAt` is set on entering a DONE column (kept when
   * already set), cleared in any other. A key over the length limit schedules a rebalance.
   */
  async move(
    cardId: string,
    actorId: string,
    clientMutationId: string | null,
    input: MoveCardInput,
  ): Promise<BoardTxResult<MoveCardResult>> {
    const found = await this.prisma.client.card.findUnique({
      where: { id: cardId },
      select: { boardId: true },
    });
    if (!found) throw notFound();
    const { boardId } = found;
    const moved = await this.boardTx.run(
      boardId,
      actorId,
      clientMutationId,
      async (tx) => {
        const [card] = await tx.$queryRaw<Card[]>`
          SELECT * FROM "Card" WHERE "id" = ${cardId}::uuid FOR UPDATE`;
        if (!card) throw notFound();
        if (card.archivedAt) throw conflict();
        const target = await tx.column.findUnique({ where: { id: input.toColumnId } });
        if (!target || target.boardId !== boardId) {
          throw new DomainError(ErrorCode.VALIDATION, 422, {
            fieldErrors: { toColumnId: ['NOT_FOUND'] },
          });
        }
        if (target.archivedAt) throw conflict();
        const others = await tx.card.findMany({
          where: { columnId: target.id, archivedAt: null, id: { not: cardId } },
          orderBy: POSITION_ORDER,
        });
        const position = positionAfter(others, this.anchor(others, input));
        const completedAt =
          target.category === 'DONE' ? (card.completedAt ?? this.clock.now()) : null;
        await tx.card.update({
          where: { id: cardId },
          data: { columnId: target.id, position, completedAt },
        });
        const move = { fromColumnId: card.columnId, toColumnId: target.id, position };
        return {
          result: { position },
          activity: [
            {
              type: 'card.moved',
              cardId,
              data: { number: card.number, title: card.title, ...move },
            },
          ],
          events: [
            {
              type: 'card.moved',
              payload: { cardId, ...move, completedAt: completedAt?.toISOString() ?? null },
            },
          ],
          touched: { cards: [cardId] },
        };
      },
      { operation: 'cards.move' },
    );
    if (needsRebalance(moved.result.position)) await this.scheduleRebalance(input.toColumnId);
    return moved;
  }

  /** Index in `others` the card goes right after (-1: the front). */
  private anchor(others: readonly Card[], { afterCardId, beforeCardId }: MoveCardInput): number {
    const after =
      afterCardId === undefined ? undefined : neighbourIndex(others, afterCardId, 'afterCardId');
    const before =
      beforeCardId === undefined ? undefined : neighbourIndex(others, beforeCardId, 'beforeCardId');
    if (after !== undefined) return after;
    if (before !== undefined) return before - 1;
    return others.length - 1;
  }

  /**
   * After the commit; the move stands even if this fails (the next long key schedules it again),
   * so a failure is logged rather than answered.
   */
  private async scheduleRebalance(columnId: string): Promise<void> {
    try {
      await this.maintenance.add(
        REBALANCE_COLUMN_JOB,
        { columnId },
        { jobId: rebalanceJobId(columnId), removeOnComplete: true, removeOnFail: true },
      );
    } catch (err) {
      this.logger.error(`Could not schedule ${rebalanceJobId(columnId)}: ${String(err)}`);
    }
  }
}
