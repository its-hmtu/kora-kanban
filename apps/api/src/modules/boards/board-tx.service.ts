import { Inject, Injectable } from '@nestjs/common';
import { boardEventEnvelope, ErrorCode, type BoardEventType } from '@kora/shared';
import { DomainError } from '../../common/errors/domain-error';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { CLOCK, type Clock } from '../auth/session.service';

/** Outbox topic of board-room events (dispatched to `board:{id}`, then webhooks etc.). */
export const BOARD_EVENT_TOPIC = 'board.event';

/** `details.reason` of the 409 that refuses a mutation of an archived (read-only) board. */
export const BOARD_ARCHIVED = 'BOARD_ARCHIVED';

/** One `ActivityEvent` row (immutable history). `cardId` links card history. */
export interface ActivityInput {
  type: string;
  cardId?: string | null;
  data: Prisma.InputJsonValue;
}

/** One board-room event; `run()` wraps it in the envelope (contracts/realtime-events.md). */
export interface EventInput {
  type: BoardEventType;
  payload: unknown;
}

/** Rows whose `updatedById` becomes the actor. Ids outside the run's board are ignored. */
export interface TouchedRows {
  boards?: string[];
  columns?: string[];
  cards?: string[];
}

/**
 * What `fn` returns. `result` must be JSON-safe (DTOs with ISO dates; no bigint, no class
 * instances): it is stored as JSON, and a replay returns that JSON form. Only successful
 * mutations are recorded: when `fn` (or anything after it) throws, the transaction rolls back and
 * no ProcessedMutation is kept, so a retry with the same clientMutationId executes again.
 */
export interface MutationOutcome<T> {
  result: T;
  /** At least one (Constitution: auditability); none → `Error('mutation without activity')`. */
  activity: ActivityInput[];
  events: EventInput[];
  touched?: TouchedRows;
}

export interface CreateOutcome<T> extends MutationOutcome<T> {
  /** The Board row `fn` inserted in the transaction. */
  boardId: string;
}

export interface BoardTxOptions {
  /**
   * Name of the operation (e.g. `cards.move`), required with a clientMutationId: a replay whose
   * board or operation differs from the stored one is a 409 CONFLICT, not a replay.
   */
  operation?: string;
  /** HTTP status of the response, stored so a replay answers with the same one. Default 200. */
  status?: number;
  /**
   * `run()` only: takes the row locks that the global lock order (`member-locks.ts`) puts before
   * the Board row (User, WorkspaceMember), in the same transaction, after the clientMutationId
   * claim and before the Board lock. What it reads under those locks stays valid for `fn`.
   */
  beforeBoardLock?: (tx: Prisma.TransactionClient) => Promise<void>;
  /**
   * Other User rows the mutation depends on (e.g. a role's target): taken `FOR KEY SHARE`
   * together with the actor's, in one statement ordered by id, before anything else is locked.
   */
  users?: readonly string[];
  /**
   * `run()` only: let the mutation through on an archived board. Archived boards are read-only:
   * every other mutation is refused after the Board lock with 409 CONFLICT
   * `{reason: 'BOARD_ARCHIVED'}`. Only the board's archive and restore operations set this.
   */
  allowArchived?: boolean;
}

export interface BoardTxResult<T> {
  /** On a replay: the stored (JSON) form of the original result. */
  result: T;
  /** The board version this mutation produced, as a decimal string. */
  boardVersion: string;
  status: number;
}

type Tx = Prisma.TransactionClient;

/** Thrown inside the transaction to roll it back when a concurrent duplicate won the race. */
class DuplicateMutation extends Error {}

/** The ProcessedMutation `response` column. */
interface StoredMutation<T> extends BoardTxResult<T> {
  boardId: string;
  operation: string;
}

/** What a clientMutationId must match to replay; `boardId` null for a create. */
interface ReplayKey {
  actorId: string | null;
  boardId: string | null;
  operation: string;
}

/**
 * Interactive transaction limits. Waits for the Board row lock happen inside the transaction and
 * count toward `timeout`, so it leaves room for several queued mutations of one busy board;
 * `maxWait` bounds the wait for a pool connection.
 */
const TX_LIMITS = { maxWait: 10_000, timeout: 15_000 } as const;

/**
 * One transaction per board mutation (research B6):
 *
 * 1. A `clientMutationId` already in `ProcessedMutation` replays the stored response without
 *    running anything (another user's id, another board or another operation → 409 CONFLICT).
 *    Otherwise the transaction first claims the id (inserts the ProcessedMutation row): a
 *    concurrent duplicate blocks on that insert until the first commits, then rolls back and
 *    replays, so it never runs `fn` against the state the first one produced.
 * 2. The actor's User row (and `options.users`) `FOR KEY SHARE`, in id order, for every
 *    mutation with an actor; then `beforeBoardLock`; then the Board row `FOR UPDATE` (global lock
 *    order in `member-locks.ts`), so mutations of one board run one at a time. An archived board
 *    is read-only: 409 `{reason: 'BOARD_ARCHIVED'}` unless `allowArchived`.
 * 3. `fn(tx)` makes the change and describes it.
 * 4. `version = version + 1`, then the `ActivityEvent`s and the `OutboxEvent`s (topic
 *    `board.event`, payload = envelope) are written with that version, `updatedById` is set on
 *    the touched rows and the `ProcessedMutation` is stored, all in the same transaction.
 *
 * `actorId` null is the system actor (automations, jobs): activity and envelopes carry a null
 * actor, `updatedById` is left as it was, and no `clientMutationId` may be given.
 */
@Injectable()
export class BoardTxService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  run<T>(
    boardId: string,
    actorId: string | null,
    clientMutationId: string | null,
    fn: (tx: Tx) => Promise<MutationOutcome<T>>,
    options: BoardTxOptions = {},
  ): Promise<BoardTxResult<T>> {
    return this.execute(boardId, actorId, clientMutationId, options, async (tx) => {
      await options.beforeBoardLock?.(tx);
      const [locked] = await tx.$queryRaw<{ archivedAt: Date | null }[]>`
        SELECT "archivedAt" FROM "Board" WHERE "id" = ${boardId}::uuid FOR UPDATE`;
      if (!locked) throw new DomainError(ErrorCode.NOT_FOUND, 404);
      if (locked.archivedAt && !options.allowArchived) {
        throw new DomainError(ErrorCode.CONFLICT, 409, { reason: BOARD_ARCHIVED });
      }
      return { boardId, ...(await fn(tx)) };
    });
  }

  /**
   * Board creation: `fn` inserts the Board row (version 0) inside the transaction and returns its
   * id with the `board.created` activity; the bump makes it version 1.
   */
  create<T>(
    actorId: string,
    clientMutationId: string | null,
    fn: (tx: Tx) => Promise<CreateOutcome<T>>,
    options: BoardTxOptions = {},
  ): Promise<BoardTxResult<T>> {
    return this.execute(null, actorId, clientMutationId, options, fn);
  }

  private async execute<T>(
    boardId: string | null,
    actorId: string | null,
    clientMutationId: string | null,
    options: BoardTxOptions,
    body: (tx: Tx) => Promise<CreateOutcome<T>>,
  ): Promise<BoardTxResult<T>> {
    const status = options.status ?? 200;
    const operation = options.operation ?? '';
    if (clientMutationId !== null) {
      if (actorId === null) throw new Error('the system actor cannot send a clientMutationId');
      if (!operation) throw new Error('a clientMutationId needs an operation name');
    }
    const key: ReplayKey = { actorId, boardId, operation };
    if (clientMutationId !== null) {
      const stored = await this.replay<T>(clientMutationId, key);
      if (stored) return stored;
    }
    try {
      return await this.prisma.client.$transaction(
        (tx) =>
          this.apply(tx, actorId, clientMutationId, operation, status, options.users ?? [], body),
        TX_LIMITS,
      );
    } catch (err) {
      if (!(err instanceof DuplicateMutation) || clientMutationId === null) throw err;
      const stored = await this.replay<T>(clientMutationId, key);
      if (!stored) throw new Error('processed mutation vanished', { cause: err });
      return stored;
    }
  }

  private async apply<T>(
    tx: Tx,
    actorId: string | null,
    clientMutationId: string | null,
    operation: string,
    status: number,
    users: readonly string[],
    body: (tx: Tx) => Promise<CreateOutcome<T>>,
  ): Promise<BoardTxResult<T>> {
    if (clientMutationId !== null && actorId !== null) {
      // Claim the id before anything else; a concurrent holder makes this wait for its outcome.
      const claimed = await tx.$executeRaw`
        INSERT INTO "ProcessedMutation" ("clientMutationId", "userId", "response")
        VALUES (${clientMutationId}::uuid, ${actorId}::uuid, '{}'::jsonb)
        ON CONFLICT ("clientMutationId") DO NOTHING`;
      if (claimed === 0) throw new DuplicateMutation();
    }

    // The User rows next, before any Workspace, member or Board lock: the activity insert takes
    // the actor's `FOR KEY SHARE` through its FK anyway, and waiting for it only after locking a
    // member or Board row would deadlock with that user's `DELETE /me` (User `FOR UPDATE` → member
    // rows). One statement in id order, so two mutations never take the same users in two orders.
    const userIds = [...new Set([...(actorId === null ? [] : [actorId]), ...users])];
    if (userIds.length > 0) {
      await tx.$queryRaw`
        SELECT 1 FROM "User" WHERE "id" = ANY(${userIds}::uuid[]) ORDER BY "id" FOR KEY SHARE`;
    }

    const { boardId, result, activity, events, touched } = await body(tx);
    if (activity.length === 0) throw new Error('mutation without activity');

    const [bumped] = await tx.$queryRaw<{ version: bigint }[]>`
      UPDATE "Board" SET "version" = "version" + 1 WHERE "id" = ${boardId}::uuid
      RETURNING "version"`;
    if (!bumped) throw new Error(`board ${boardId} vanished inside its transaction`);
    const version = bumped.version;
    const boardVersion = version.toString();

    await tx.activityEvent.createMany({
      data: activity.map((a) => ({
        boardId,
        cardId: a.cardId ?? null,
        actorId,
        type: a.type,
        data: a.data,
        boardVersion: version,
      })),
    });

    if (events.length > 0) {
      const at = this.clock.now().toISOString();
      await tx.outboxEvent.createMany({
        data: events.map((e) => ({
          boardId,
          topic: BOARD_EVENT_TOPIC,
          boardVersion: version,
          payload: boardEventEnvelope.parse({
            boardId,
            boardVersion,
            type: e.type,
            actorId,
            clientMutationId,
            at,
            payload: e.payload,
          }) as Prisma.InputJsonValue,
        })),
      });
    }

    if (actorId !== null && touched) await this.markUpdated(tx, boardId, actorId, touched);

    const response: BoardTxResult<T> = { result, boardVersion, status };
    if (clientMutationId !== null) {
      const stored: StoredMutation<T> = { ...response, boardId, operation };
      await tx.$executeRaw`
        UPDATE "ProcessedMutation" SET "response" = ${JSON.stringify(stored)}::jsonb
        WHERE "clientMutationId" = ${clientMutationId}::uuid`;
    }
    return response;
  }

  private async markUpdated(tx: Tx, boardId: string, actorId: string, touched: TouchedRows) {
    const data = { updatedById: actorId };
    if (touched.boards?.includes(boardId)) {
      await tx.board.update({ where: { id: boardId }, data });
    }
    if (touched.columns?.length) {
      await tx.column.updateMany({ where: { boardId, id: { in: touched.columns } }, data });
    }
    if (touched.cards?.length) {
      await tx.card.updateMany({ where: { boardId, id: { in: touched.cards } }, data });
    }
  }

  /**
   * The stored response of a processed mutation, or null when the id is unused. 409 CONFLICT when
   * it was recorded for another user, another board (`boardId` null skips that check: a create)
   * or another operation.
   */
  private async replay<T>(
    clientMutationId: string,
    key: ReplayKey,
  ): Promise<BoardTxResult<T> | null> {
    const row = await this.prisma.client.processedMutation.findUnique({
      where: { clientMutationId },
      select: { userId: true, response: true },
    });
    if (!row) return null;
    const stored = row.response as unknown as StoredMutation<T>;
    if (
      row.userId !== key.actorId ||
      stored.operation !== key.operation ||
      (key.boardId !== null && stored.boardId !== key.boardId)
    ) {
      throw new DomainError(ErrorCode.CONFLICT, 409);
    }
    return { result: stored.result, boardVersion: stored.boardVersion, status: stored.status };
  }
}
