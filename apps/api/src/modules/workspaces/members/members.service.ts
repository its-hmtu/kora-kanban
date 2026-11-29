import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ErrorCode,
  hasWorkspacePermission,
  uuid,
  type UpdateMemberRoleInput,
  type WorkspaceMemberDto,
} from '@kora/shared';
import { DomainError } from '../../../common/errors/domain-error';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../../infra/prisma/prisma.service';
import { deleteBoardMemberships } from '../../boards/board-member-cleanup';
import {
  WORKSPACE_ACCESS_CHANGED_EVENT,
  WorkspaceAccessChangedEvent,
} from '../workspace-access-changed.event';
import {
  hasOtherActiveOwner,
  withActive,
  type LockedMember,
  type LockedMemberRow,
} from '../member-locks';

const notFound = () => new DomainError(ErrorCode.NOT_FOUND, 404);
const forbidden = () => new DomainError(ErrorCode.FORBIDDEN, 403);
const lastOwner = () => new DomainError(ErrorCode.LAST_OWNER, 409);

const MEMBER_SELECT = {
  role: true,
  joinedAt: true,
  user: { select: { id: true, name: true, email: true, avatarUrl: true } },
} satisfies Prisma.WorkspaceMemberSelect;

const toDto = (row: Prisma.WorkspaceMemberGetPayload<{ select: typeof MEMBER_SELECT }>) =>
  ({
    userId: row.user.id,
    name: row.user.name,
    email: row.user.email,
    avatarUrl: row.user.avatarUrl,
    role: row.role,
    joinedAt: row.joinedAt.toISOString(),
  }) satisfies WorkspaceMemberDto;

/**
 * Workspace members (contracts/rest-api.md "Workspaces & members", `/workspaces/:wid/members`).
 * Role changes and removals keep at least one active Owner per workspace (FR-016) under the member
 * lock protocol (see `member-locks.ts`).
 */
@Injectable()
export class MembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  /** The workspace's members with an active (not deleted) account, sorted by name. */
  async list(workspaceId: string): Promise<WorkspaceMemberDto[]> {
    const rows = await this.prisma.client.workspaceMember.findMany({
      where: { workspaceId, user: { deletedAt: null } },
      select: MEMBER_SELECT,
    });
    return rows
      .map(toDto)
      .sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
  }

  /**
   * Sets `targetId`'s role. Touching an Owner, or making someone Owner, needs "Manage Owners";
   * downgrading the last active Owner → 409 LAST_OWNER. Emits an access change when the role
   * actually changed.
   */
  async changeRole(
    workspaceId: string,
    callerId: string,
    targetId: string,
    { role }: UpdateMemberRoleInput,
  ): Promise<WorkspaceMemberDto> {
    const { member, changed } = await this.prisma.client.$transaction(async (tx) => {
      const { locked, caller, target } = await this.lock(tx, workspaceId, callerId, targetId);
      if (!hasWorkspacePermission(caller.role, 'workspace.members.manage')) throw forbidden();
      if (
        (target.role === 'OWNER' || role === 'OWNER') &&
        !hasWorkspacePermission(caller.role, 'workspace.owners.manage')
      ) {
        throw forbidden();
      }
      if (target.role === 'OWNER' && role !== 'OWNER') {
        if (!hasOtherActiveOwner(locked, workspaceId, targetId)) throw lastOwner();
      }
      const where = { workspaceId_userId: { workspaceId, userId: targetId } };
      if (target.role === role) {
        return {
          member: await tx.workspaceMember.findUniqueOrThrow({ where, select: MEMBER_SELECT }),
          changed: false,
        };
      }
      return {
        member: await tx.workspaceMember.update({ where, data: { role }, select: MEMBER_SELECT }),
        changed: true,
      };
    });
    if (changed) this.emitAccessChanged(workspaceId, targetId);
    return toDto(member);
  }

  /**
   * Removes `targetId` from the workspace. Anyone may remove themselves (leave); removing someone
   * else needs "Change roles and remove members", and removing an Owner "Manage Owners". Removing
   * the last active Owner → 409 LAST_OWNER. Their board roles in the workspace go with it.
   */
  async remove(workspaceId: string, callerId: string, targetId: string): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const { locked, caller, target } = await this.lock(tx, workspaceId, callerId, targetId);
      if (targetId !== callerId) {
        if (!hasWorkspacePermission(caller.role, 'workspace.members.manage')) throw forbidden();
        if (
          target.role === 'OWNER' &&
          !hasWorkspacePermission(caller.role, 'workspace.owners.manage')
        ) {
          throw forbidden();
        }
      }
      if (target.role === 'OWNER' && !hasOtherActiveOwner(locked, workspaceId, targetId)) {
        throw lastOwner();
      }
      await tx.workspaceMember.delete({
        where: { workspaceId_userId: { workspaceId, userId: targetId } },
      });
      await deleteBoardMemberships(tx, targetId, workspaceId);
    });
    this.emitAccessChanged(workspaceId, targetId);
  }

  /**
   * The member lock protocol for one workspace: locks the caller's and the target's rows and every
   * OWNER row, in `userId` order, and returns them with the caller's and target's (current) roles.
   * The caller or target is no longer a member → 404.
   */
  private async lock(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    callerId: string,
    targetId: string,
  ): Promise<{ locked: LockedMember[]; caller: LockedMember; target: LockedMember }> {
    if (!uuid.safeParse(targetId).success) throw notFound();
    const rows = await tx.$queryRaw<LockedMemberRow[]>`
      SELECT "workspaceId", "userId", "role"::text AS "role" FROM "WorkspaceMember"
      WHERE "workspaceId" = ${workspaceId}::uuid
        AND ("role" = 'OWNER' OR "userId" IN (${callerId}::uuid, ${targetId}::uuid))
      ORDER BY "userId"
      FOR UPDATE`;
    const locked = await withActive(tx, rows);
    const caller = locked.find((m) => m.userId === callerId);
    const target = locked.find((m) => m.userId === targetId);
    if (!caller || !target) throw notFound();
    return { locked, caller, target };
  }

  private emitAccessChanged(workspaceId: string, userId: string): void {
    this.events.emit(
      WORKSPACE_ACCESS_CHANGED_EVENT,
      new WorkspaceAccessChangedEvent({ workspaceId, userId }),
    );
  }
}
