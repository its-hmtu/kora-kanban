import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ErrorCode,
  type CreateWorkspaceInput,
  type DeleteWorkspaceInput,
  type UpdateWorkspaceInput,
  type WorkspaceDetail,
  type WorkspaceRole,
  type WorkspaceSummary,
} from '@kora/shared';
import { DomainError } from '../../common/errors/domain-error';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import {
  hasOtherActiveOwner,
  lockUserForMembership,
  withActive,
  type LockedMemberRow,
} from './member-locks';
import { slugify, withSlugSuffix } from './slug';
import {
  WORKSPACE_ACCESS_CHANGED_EVENT,
  WorkspaceAccessChangedEvent,
} from './workspace-access-changed.event';

/** Attempts with a random suffix after the plain slug is taken. */
const SLUG_SUFFIX_ATTEMPTS = 5;

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);

const notFound = () => new DomainError(ErrorCode.NOT_FOUND, 404);

interface DetailRow {
  id: string;
  name: string;
  slug: string;
  createdAt: Date;
  _count: { members: number };
}
const DETAIL_SELECT = {
  id: true,
  name: true,
  slug: true,
  createdAt: true,
  _count: { select: { members: true } },
} satisfies Prisma.WorkspaceSelect;

const toDetail = (ws: DetailRow, role: WorkspaceRole): WorkspaceDetail => ({
  id: ws.id,
  name: ws.name,
  slug: ws.slug,
  role,
  createdAt: ws.createdAt.toISOString(),
  memberCount: ws._count.members,
});

/** Workspaces (contracts/rest-api.md "Workspaces & members", `/workspaces[/:wid]` rows). */
@Injectable()
export class WorkspacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  /** The user's workspaces with their role, sorted by name. */
  async listForUser(userId: string): Promise<WorkspaceSummary[]> {
    const rows = await this.prisma.client.workspaceMember.findMany({
      where: { userId },
      select: { role: true, workspace: { select: { id: true, name: true, slug: true } } },
    });
    return rows.map(({ role, workspace }) => ({ ...workspace, role })).sort(byName);
  }

  /**
   * Creates the workspace with the caller as its OWNER, in one transaction that holds the caller's
   * user row (`lockUserForMembership`; a deleted account or revoked session → 401). The slug comes from the name; when
   * taken, a random suffix is added and the transaction retried.
   */
  async create(
    userId: string,
    sessionId: string,
    { name }: CreateWorkspaceInput,
  ): Promise<WorkspaceDetail> {
    const base = slugify(name);
    for (let attempt = 0; ; attempt++) {
      const slug = attempt === 0 ? base : withSlugSuffix(base);
      try {
        const ws = await this.prisma.client.$transaction(async (tx) => {
          await lockUserForMembership(tx, userId, sessionId);
          return tx.workspace.create({
            data: {
              name,
              slug,
              createdById: userId,
              members: { create: { userId, role: 'OWNER' } },
            },
            select: DETAIL_SELECT,
          });
        });
        return toDetail(ws, 'OWNER');
      } catch (error) {
        if (!isUniqueViolation(error) || attempt >= SLUG_SUFFIX_ATTEMPTS) throw error;
      }
    }
  }

  /** The workspace as the member `userId` sees it; 404 when not a member. */
  async get(workspaceId: string, userId: string): Promise<WorkspaceDetail> {
    const member = await this.prisma.client.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { role: true, workspace: { select: DETAIL_SELECT } },
    });
    if (!member) throw notFound();
    return toDetail(member.workspace, member.role);
  }

  /** Renames the workspace; the slug never changes. */
  async rename(
    workspaceId: string,
    userId: string,
    { name }: UpdateWorkspaceInput,
  ): Promise<WorkspaceDetail> {
    const { count } = await this.prisma.client.workspace.updateMany({
      where: { id: workspaceId },
      data: { name },
    });
    if (count !== 1) throw notFound();
    return this.get(workspaceId, userId);
  }

  /**
   * Hard delete (memberships, invitations and everything below cascade) once `confirm` equals the
   * current name exactly. Follows the member lock protocol (see `member-locks.ts`): the
   * workspace row first, so no member can join in between, then its invitation rows (the cascade
   * deletes them; taking them before any member row means it never holds a member row an OAuth
   * takeover waits for while that takeover holds an invitation), then every member row in
   * `userId` order before the cascade, so it cannot deadlock with `DELETE /me` or a member change.
   * After commit every former member gets a `WorkspaceAccessChangedEvent`.
   */
  async delete(workspaceId: string, { confirm }: DeleteWorkspaceInput): Promise<void> {
    const removed = await this.prisma.client.$transaction(async (tx) => {
      const [ws] = await tx.$queryRaw<{ name: string }[]>`
        SELECT "name" FROM "Workspace" WHERE "id" = ${workspaceId}::uuid FOR UPDATE`;
      if (!ws) throw notFound();
      if (ws.name !== confirm) {
        throw new DomainError(ErrorCode.VALIDATION, 422, {
          fieldErrors: { confirm: ['CONFIRM_MISMATCH'] },
        });
      }
      await tx.$queryRaw`
        SELECT 1 FROM "Invitation" WHERE "workspaceId" = ${workspaceId}::uuid
        ORDER BY "id"
        FOR UPDATE`;
      const members = await tx.$queryRaw<{ userId: string }[]>`
        SELECT "userId" FROM "WorkspaceMember" WHERE "workspaceId" = ${workspaceId}::uuid
        ORDER BY "userId"
        FOR UPDATE`;
      await tx.workspace.delete({ where: { id: workspaceId } });
      return members;
    });
    for (const { userId } of removed) {
      this.events.emit(
        WORKSPACE_ACCESS_CHANGED_EVENT,
        new WorkspaceAccessChangedEvent({ workspaceId, userId }),
      );
    }
  }

  /**
   * Inside the caller's transaction: locks every membership row of `userId` plus every OWNER row
   * of those workspaces (the member lock protocol, see `member-locks.ts`), then returns the
   * workspaces where `userId` is an Owner and no other Owner with an active (not deleted) account
   * remains, sorted by name. The user's own rows are locked whatever their role, so a promotion
   * that commits while this waits is seen, and the workspace's other Owners are locked with it.
   */
  async lockSoleOwnedWorkspaces(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<{ id: string; name: string }[]> {
    const rows = await tx.$queryRaw<LockedMemberRow[]>`
      SELECT "workspaceId", "userId", "role"::text AS "role" FROM "WorkspaceMember"
      WHERE ("role" = 'OWNER' OR "userId" = ${userId}::uuid)
        AND "workspaceId" IN (
          SELECT "workspaceId" FROM "WorkspaceMember" WHERE "userId" = ${userId}::uuid)
      ORDER BY "workspaceId", "userId"
      FOR UPDATE`;
    const locked = await withActive(tx, rows);
    const owned = locked.filter((m) => m.userId === userId && m.role === 'OWNER');
    const soleOwned = owned
      .filter((own) => !hasOtherActiveOwner(locked, own.workspaceId, userId))
      .map((own) => own.workspaceId);
    if (!soleOwned.length) return [];
    const workspaces = await tx.workspace.findMany({
      where: { id: { in: soleOwned } },
      select: { id: true, name: true },
    });
    return workspaces.sort(byName);
  }
}
