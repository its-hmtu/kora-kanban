import { Inject, Injectable } from '@nestjs/common';
import {
  ErrorCode,
  type CardDetail,
  type CardSummary,
  type CreateCardInput,
  type UpdateCardInput,
} from '@kora/shared';
import { DomainError } from '../../common/errors/domain-error';
import type { Card, Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { CLOCK, type Clock } from '../auth/session.service';
import { POSITION_ORDER, toCardDetail, toCardSummary } from '../boards/board-dto';
import { BoardTxService, type BoardTxResult } from '../boards/board-tx.service';
import { freePosition, neighbourIndex, positionAfter } from '../boards/positions';

type Tx = Prisma.TransactionClient;

const notFound = () => new DomainError(ErrorCode.NOT_FOUND, 404);
const conflict = () => new DomainError(ErrorCode.CONFLICT, 409);

const liveCards = (tx: Tx, columnId: string) =>
  tx.card.findMany({ where: { columnId, archivedAt: null }, orderBy: POSITION_ORDER });

/**
 * Activity `data` of a card names it by number and title: `ActivityEvent.cardId` is set to null
 * when the card is permanently deleted, and the history must stay readable.
 */
const named = (card: Card) => ({ number: card.number, title: card.title });

/**
 * Cards, core (contracts/rest-api.md "Cards & details"): create, read, rename, archive, restore
 * and permanent delete, every change through BoardTxService with one `card.*` activity and event.
 */
@Injectable()
export class CardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly boardTx: BoardTxService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Into a live column (archived → 409), at its end or right after `afterCardId` (else 422). The
   * number comes from `Board.nextCardNumber`, incremented under the board lock: no gaps, no
   * duplicates.
   */
  async create(
    columnId: string,
    actorId: string,
    clientMutationId: string | null,
    { title, afterCardId }: CreateCardInput,
  ): Promise<BoardTxResult<CardSummary>> {
    const column = await this.prisma.client.column.findUnique({
      where: { id: columnId },
      select: { boardId: true },
    });
    if (!column) throw notFound();
    const { boardId } = column;
    return this.boardTx.run(
      boardId,
      actorId,
      clientMutationId,
      async (tx) => {
        const target = await tx.column.findUnique({ where: { id: columnId } });
        if (!target) throw notFound();
        if (target.archivedAt) throw conflict();
        const cards = await liveCards(tx, columnId);
        const after =
          afterCardId === undefined
            ? cards.length - 1
            : neighbourIndex(cards, afterCardId, 'afterCardId');
        const [next] = await tx.$queryRaw<{ number: number }[]>`
          UPDATE "Board" SET "nextCardNumber" = "nextCardNumber" + 1
          WHERE "id" = ${boardId}::uuid
          RETURNING "nextCardNumber" - 1 AS "number"`;
        if (!next) throw notFound();
        const card = await tx.card.create({
          data: {
            boardId,
            columnId,
            number: next.number,
            title,
            position: positionAfter(cards, after),
            createdById: actorId,
            updatedById: actorId,
          },
        });
        const summary = toCardSummary(card);
        return {
          result: summary,
          activity: [{ type: 'card.created', cardId: card.id, data: { ...named(card), columnId } }],
          events: [{ type: 'card.created', payload: summary }],
        };
      },
      { operation: 'cards.create', status: 201 },
    );
  }

  /** `GET /cards/:id`, archived cards included. */
  async get(cardId: string): Promise<CardDetail> {
    const card = await this.prisma.client.card.findUnique({ where: { id: cardId } });
    if (!card) throw notFound();
    return toCardDetail(card);
  }

  /** Renames a live card (archived → 409); `card.updated` with the changed fields. */
  async update(
    cardId: string,
    actorId: string,
    clientMutationId: string | null,
    { title }: UpdateCardInput,
  ): Promise<BoardTxResult<CardDetail>> {
    return this.boardTx.run(
      await this.boardOf(cardId),
      actorId,
      clientMutationId,
      async (tx) => {
        const before = await this.cardIn(tx, cardId);
        if (before.archivedAt) throw conflict();
        const card = await tx.card.update({ where: { id: cardId }, data: { title } });
        const changed = before.title !== card.title;
        return {
          result: toCardDetail(card),
          activity: [
            {
              type: 'card.updated',
              cardId,
              data: {
                ...named(card),
                changes: changed ? { title: { from: before.title, to: card.title } } : {},
              },
            },
          ],
          events: [{ type: 'card.updated', payload: { cardId, fields: changed ? { title } : {} } }],
          touched: { cards: [cardId] },
        };
      },
      { operation: 'cards.update' },
    );
  }

  /** Archives a live card (else 409). */
  async archive(
    cardId: string,
    actorId: string,
    clientMutationId: string | null,
  ): Promise<BoardTxResult<CardDetail>> {
    return this.boardTx.run(
      await this.boardOf(cardId),
      actorId,
      clientMutationId,
      async (tx) => {
        const current = await this.cardIn(tx, cardId);
        if (current.archivedAt) throw conflict();
        const card = await tx.card.update({
          where: { id: cardId },
          data: { archivedAt: this.clock.now(), archivedById: actorId },
        });
        return {
          result: toCardDetail(card),
          activity: [{ type: 'card.archived', cardId, data: named(card) }],
          events: [{ type: 'card.archived', payload: { cardId } }],
          touched: { cards: [cardId] },
        };
      },
      { operation: 'cards.archive' },
    );
  }

  /**
   * Restores an archived card (else 409) into its column, which must be live (else 409: restore
   * the column, which brings back the cards archived with it). At its old position unless a live
   * card has taken that key meanwhile (then at the end).
   */
  async restore(
    cardId: string,
    actorId: string,
    clientMutationId: string | null,
  ): Promise<BoardTxResult<CardDetail>> {
    return this.boardTx.run(
      await this.boardOf(cardId),
      actorId,
      clientMutationId,
      async (tx) => {
        const current = await this.cardIn(tx, cardId);
        if (!current.archivedAt || current.columnId === null) throw conflict();
        const column = await tx.column.findUniqueOrThrow({ where: { id: current.columnId } });
        if (column.archivedAt) throw conflict();
        const position = freePosition(await liveCards(tx, column.id), current.position);
        const card = await tx.card.update({
          where: { id: cardId },
          data: { archivedAt: null, archivedById: null, position },
        });
        return {
          result: toCardDetail(card),
          activity: [{ type: 'card.restored', cardId, data: named(card) }],
          events: [{ type: 'card.restored', payload: { cardId } }],
          touched: { cards: [cardId] },
        };
      },
      { operation: 'cards.restore' },
    );
  }

  /**
   * Permanently deletes an archived card (live → 409). Its earlier activity keeps the board but
   * loses the link (`cardId` SET NULL); the `card.deleted` activity has a null `cardId` too (the
   * row is gone) and names the card in its data. A retry after success answers 404.
   */
  async delete(
    cardId: string,
    actorId: string,
    clientMutationId: string | null,
  ): Promise<BoardTxResult<object>> {
    return this.boardTx.run(
      await this.boardOf(cardId),
      actorId,
      clientMutationId,
      async (tx) => {
        const card = await this.cardIn(tx, cardId);
        if (!card.archivedAt) throw conflict();
        await tx.card.delete({ where: { id: cardId } });
        return {
          result: {},
          activity: [{ type: 'card.deleted', cardId: null, data: { cardId, ...named(card) } }],
          events: [{ type: 'card.deleted', payload: { cardId } }],
        };
      },
      { operation: 'cards.delete' },
    );
  }

  /** The card's board (a card never changes boards), or 404. */
  private async boardOf(cardId: string): Promise<string> {
    const card = await this.prisma.client.card.findUnique({
      where: { id: cardId },
      select: { boardId: true },
    });
    if (!card) throw notFound();
    return card.boardId;
  }

  /** The card, read under the board lock (404 when deleted meanwhile). */
  private async cardIn(tx: Tx, cardId: string): Promise<Card> {
    const card = await tx.card.findUnique({ where: { id: cardId } });
    if (!card) throw notFound();
    return card;
  }
}
