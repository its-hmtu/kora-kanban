import { Injectable } from '@nestjs/common';
import { ErrorCode, rebalance } from '@kora/shared';
import { DomainError } from '../../common/errors/domain-error';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { POSITION_ORDER } from '../boards/board-dto';
import { BOARD_ARCHIVED, BoardTxService } from '../boards/board-tx.service';

/** `maintenance` job that rewrites a column's card keys once one grew past the limit. */
export const REBALANCE_COLUMN_JOB = 'rebalance-column';

export interface RebalanceColumnJob {
  columnId: string;
}

/**
 * BullMQ job id of a column's rebalance: one waiting job per column, so a burst of long keys
 * schedules it once (the job is removed when it finishes, so a later long key schedules it again).
 */
export const rebalanceJobId = (columnId: string) => `${REBALANCE_COLUMN_JOB}-${columnId}`;

/**
 * Rewrites the positions of every card in a column (archived ones too, so a restore still lands
 * where it was) with `rebalance(count)`, keeping their order, in one BoardTxService mutation by the
 * system actor: `actorId` null, one `column.rebalanced` activity with `data.system: 'rebalance'`
 * and one `column.rebalanced` event with the new positions. Run by the MaintenanceProcessor (the
 * `maintenance` queue's one consumer) for `rebalance-column` jobs.
 *
 * A column deleted meanwhile, or a board deleted or archived (read-only) meanwhile, is skipped.
 */
@Injectable()
export class ColumnRebalanceProcessor {
  constructor(
    private readonly prisma: PrismaService,
    private readonly boardTx: BoardTxService,
  ) {}

  async run(columnId: string): Promise<void> {
    const column = await this.prisma.client.column.findUnique({
      where: { id: columnId },
      select: { boardId: true },
    });
    if (!column) return;
    try {
      await this.boardTx.run(column.boardId, null, null, async (tx) => {
        const cards = await tx.card.findMany({
          where: { columnId },
          orderBy: POSITION_ORDER,
          select: { id: true },
        });
        const keys = rebalance(cards.length);
        const positions = cards.map((card, i) => ({ cardId: card.id, position: keys[i]! }));
        for (const { cardId, position } of positions) {
          await tx.card.update({ where: { id: cardId }, data: { position } });
        }
        return {
          result: null,
          activity: [{ type: 'column.rebalanced', data: { columnId, system: 'rebalance' } }],
          events: [{ type: 'column.rebalanced', payload: { columnId, positions } }],
        };
      });
    } catch (err) {
      if (err instanceof DomainError && isSkipped(err)) return;
      throw err;
    }
  }
}

const isSkipped = (err: DomainError) =>
  err.code === ErrorCode.NOT_FOUND ||
  (err.code === ErrorCode.CONFLICT && err.details?.reason === BOARD_ARCHIVED);
