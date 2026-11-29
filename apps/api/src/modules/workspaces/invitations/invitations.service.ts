import { Inject, Injectable } from '@nestjs/common';
import {
  ErrorCode,
  hasWorkspacePermission,
  uuid,
  type AcceptInvitationResult,
  type CreateInvitationInput,
  type InvitationDto,
  type InvitationPreview,
  type InvitationStatus,
  type WorkspaceRole,
} from '@kora/shared';
import { resolveLocale } from '../../../common/i18n/messages';
import { DomainError } from '../../../common/errors/domain-error';
import type { Prisma } from '../../../generated/prisma/client';
import type { InvitationStatus as DbInvitationStatus } from '../../../generated/prisma/enums';
import { APP_CONFIG } from '../../../infra/config/config.module';
import type { Env } from '../../../infra/config/env';
import { CryptoService } from '../../../infra/crypto/crypto.service';
import { MailService } from '../../../infra/mail/mail.service';
import { PrismaService } from '../../../infra/prisma/prisma.service';
import { CLOCK, type Clock } from '../../auth/session.service';
import { lockUserForMembership } from '../member-locks';

/** An invitation is valid for 7 days (data-model.md "Invitation"). */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Bytes of entropy in an invitation token (base64url in the link; only its sha256 is stored). */
const TOKEN_BYTES = 32;

const notFound = () => new DomainError(ErrorCode.NOT_FOUND, 404);

/** The shared `InvitationStatus` union lists exactly the database enum's statuses (both ways). */
type SameUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const INVITATION_STATUS_IN_SYNC = true satisfies SameUnion<
  InvitationStatus,
  DbInvitationStatus
>;

const DTO_SELECT = {
  id: true,
  email: true,
  role: true,
  status: true,
  expiresAt: true,
  invitedBy: { select: { id: true, name: true } },
} satisfies Prisma.InvitationSelect;

const toDto = (row: Prisma.InvitationGetPayload<{ select: typeof DTO_SELECT }>): InvitationDto => ({
  id: row.id,
  email: row.email,
  role: row.role,
  status: row.status,
  expiresAt: row.expiresAt.toISOString(),
  invitedBy: row.invitedBy,
});

interface LockedInvitation {
  id: string;
  email: string | null;
  role: WorkspaceRole;
  status: string;
  expiresAt: Date;
  invitedById: string;
}

/**
 * Whether an inviter whose role is `inviterRole` (undefined: not a member, or a deleted account)
 * may issue an invite for `role`. A pending invite is only valid while this holds for its inviter
 * (preview and accept check it again, so an invite does not outlive its inviter's authority).
 */
const mayInvite = (inviterRole: WorkspaceRole | undefined, role: WorkspaceRole): boolean =>
  inviterRole !== undefined &&
  hasWorkspacePermission(inviterRole, 'workspace.members.invite') &&
  (role !== 'ADMIN' || hasWorkspacePermission(inviterRole, 'workspace.members.inviteAdmin'));

/**
 * Workspace invitations (contracts/rest-api.md "Workspaces & members", FR-011): email invites are
 * single use, link invites (`email` null) are multi-use until revoked or expired. Both expire 7
 * days after creation. The raw token appears only in the creation response and the email.
 */
@Injectable()
export class InvitationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly mail: MailService,
    @Inject(APP_CONFIG) private readonly config: Env,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Creates an invite. Inviting an Admin needs "Invite or promote to Admin". An email invite needs
   * the inviter's own email verified (403 EMAIL_NOT_VERIFIED); one to an existing member → 409
   * CONFLICT; a pending invite for the same address is revoked and replaced,
   * and the invitation email is enqueued after commit. `url` is the only copy of the token.
   *
   * The inviter's access is decided inside the transaction, from locked rows, in the order
   * Workspace → User → member (as `accept` and the OAuth takeover): the workspace row
   * `FOR KEY SHARE`, the inviter's user row `FOR SHARE` (`lockUserForMembership`: a deleted
   * account or revoked session → 401; taken before the member row, as `DELETE /me` does, so the
   * invitation insert's foreign-key lock on it cannot deadlock with an account deletion), then the
   * inviter's own member row `FOR SHARE` (gone → 404, role without the permission → 403). A member
   * removal or role change, workspace deletion, account deletion or OAuth takeover either waits
   * for this invite (and then sees it) or makes this request fail.
   */
  async create(
    workspaceId: string,
    inviterId: string,
    sessionId: string,
    { email, role }: CreateInvitationInput,
  ): Promise<{ invitation: InvitationDto; url: string }> {
    const token = this.crypto.randomToken(TOKEN_BYTES);
    const expiresAt = new Date(this.clock.now().getTime() + INVITATION_TTL_MS);
    const invitation = await this.prisma.client.$transaction(async (tx) => {
      const [ws] = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM "Workspace" WHERE "id" = ${workspaceId}::uuid FOR KEY SHARE`;
      if (!ws) throw notFound();
      const inviterUser = await lockUserForMembership(tx, inviterId, sessionId);
      const [inviter] = await tx.$queryRaw<{ role: WorkspaceRole }[]>`
        SELECT "role"::text AS "role" FROM "WorkspaceMember"
        WHERE "workspaceId" = ${workspaceId}::uuid AND "userId" = ${inviterId}::uuid
        FOR SHARE`;
      if (!inviter) throw notFound();
      if (!mayInvite(inviter.role, role)) throw new DomainError(ErrorCode.FORBIDDEN, 403);
      if (email !== undefined && !inviterUser.emailVerifiedAt) {
        // Email invites send mail on the inviter's behalf (anti-spam, with the route's rate limit).
        throw new DomainError(ErrorCode.FORBIDDEN, 403, { reason: 'EMAIL_NOT_VERIFIED' });
      }
      if (email !== undefined) {
        // Serializes invites for one address, so "revoke and replace" leaves one pending invite.
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtextextended(${`invite:${workspaceId}:${email.toLowerCase()}`}, 0))`;
        const member = await tx.workspaceMember.findFirst({
          where: { workspaceId, user: { email, deletedAt: null } },
          select: { userId: true },
        });
        if (member) throw new DomainError(ErrorCode.CONFLICT, 409);
        await tx.invitation.updateMany({
          where: { workspaceId, email, status: 'PENDING' },
          data: { status: 'REVOKED' },
        });
      }
      return tx.invitation.create({
        data: {
          workspaceId,
          email: email ?? null,
          role,
          tokenHash: this.crypto.sha256(token),
          invitedById: inviterId,
          expiresAt,
        },
        select: {
          ...DTO_SELECT,
          workspace: { select: { name: true } },
          invitedBy: { select: { id: true, name: true, locale: true } },
        },
      });
    });

    const url = `${this.config.APP_URL}/invite/${token}`;
    if (email !== undefined) {
      const invitee = await this.prisma.client.user.findFirst({
        where: { email, deletedAt: null },
        select: { locale: true },
      });
      await this.mail.send({
        to: email,
        template: 'invitation',
        props: {
          workspaceName: invitation.workspace.name,
          inviterName: invitation.invitedBy.name,
          role,
          url,
        },
        locale: resolveLocale(invitee?.locale ?? invitation.invitedBy.locale, undefined),
      });
    }
    const { id, name } = invitation.invitedBy;
    return { invitation: toDto({ ...invitation, invitedBy: { id, name } }), url };
  }

  /** The workspace's pending, unexpired invites, newest first. */
  async list(workspaceId: string): Promise<InvitationDto[]> {
    const rows = await this.prisma.client.invitation.findMany({
      where: { workspaceId, status: 'PENDING', expiresAt: { gt: this.clock.now() } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: DTO_SELECT,
    });
    return rows.map(toDto);
  }

  /** Revokes a pending invite of the workspace; anything else → 404. */
  async revoke(workspaceId: string, invitationId: string): Promise<void> {
    if (!uuid.safeParse(invitationId).success) throw notFound();
    const { count } = await this.prisma.client.invitation.updateMany({
      where: { id: invitationId, workspaceId, status: 'PENDING' },
      data: { status: 'REVOKED' },
    });
    if (count !== 1) throw notFound();
  }

  /**
   * Public preview; unknown, revoked, accepted and expired invites, and invites whose inviter can
   * no longer issue them (removed, demoted, account deleted), are one and the same 404.
   */
  async preview(token: string): Promise<InvitationPreview> {
    const row = await this.prisma.client.invitation.findUnique({
      where: { tokenHash: this.crypto.sha256(token) },
      select: {
        workspaceId: true,
        email: true,
        role: true,
        status: true,
        expiresAt: true,
        workspace: { select: { name: true } },
        invitedBy: { select: { id: true, name: true, deletedAt: true } },
      },
    });
    if (!row || row.status !== 'PENDING' || row.expiresAt <= this.clock.now()) throw notFound();
    const inviter = row.invitedBy.deletedAt
      ? null
      : await this.prisma.client.workspaceMember.findUnique({
          where: {
            workspaceId_userId: { workspaceId: row.workspaceId, userId: row.invitedBy.id },
          },
          select: { role: true },
        });
    if (!mayInvite(inviter?.role, row.role)) throw notFound();
    return {
      workspace: { name: row.workspace.name },
      inviter: { name: row.invitedBy.name },
      role: row.role,
      kind: row.email === null ? 'link' : 'email',
    };
  }

  /**
   * Joins the workspace with the invite's role. An email invite needs the caller's email to match
   * (case-insensitively, 403 EMAIL_MISMATCH) and be verified (403 EMAIL_NOT_VERIFIED); it is then
   * marked ACCEPTED. A link invite stays PENDING. An existing member keeps their role
   * (`alreadyMember: true`). An invite whose inviter can no longer issue it is the same 404 as an
   * unknown one.
   *
   * Locks, in order (see "Joins" in `member-locks.ts`): the workspace row `FOR KEY SHARE` (a
   * workspace delete takes it `FOR UPDATE` first too, so one waits for the other; renames do not
   * conflict), the invite row `FOR UPDATE` (serializes with revoke and other accepts), the caller's
   * user row `FOR SHARE` (`lockUserForMembership`, against `DELETE /me` and the OAuth takeover; a
   * revoked session → 401), then the inviter's member row `FOR SHARE`, so a removal or demotion of
   * the inviter either commits first (and this sees it) or waits until this join has committed.
   * An invite found expired by time is marked EXPIRED (committed) and answered with 404.
   */
  async accept(token: string, userId: string, sessionId: string): Promise<AcceptInvitationResult> {
    const tokenHash = this.crypto.sha256(token);
    const result = await this.prisma.client.$transaction(async (tx) => {
      const found = await tx.invitation.findUnique({
        where: { tokenHash },
        select: { workspaceId: true },
      });
      if (!found) return null;
      const [ws] = await tx.$queryRaw<{ id: string; name: string; slug: string }[]>`
        SELECT "id", "name", "slug" FROM "Workspace" WHERE "id" = ${found.workspaceId}::uuid
        FOR KEY SHARE`;
      if (!ws) return null;
      const [invite] = await tx.$queryRaw<LockedInvitation[]>`
        SELECT "id", "email"::text AS "email", "role"::text AS "role", "status"::text AS "status",
          "expiresAt", "invitedById"
        FROM "Invitation" WHERE "tokenHash" = ${tokenHash}
        FOR UPDATE`;
      if (!invite || invite.status !== 'PENDING') return null;
      if (invite.expiresAt <= this.clock.now()) {
        await tx.invitation.update({ where: { id: invite.id }, data: { status: 'EXPIRED' } });
        return null;
      }

      const user = await lockUserForMembership(tx, userId, sessionId);
      if (!(await this.inviterMayStillInvite(tx, ws.id, invite))) return null;
      if (invite.email !== null) {
        if (invite.email.toLowerCase() !== user.email.toLowerCase()) {
          throw new DomainError(ErrorCode.FORBIDDEN, 403, { reason: 'EMAIL_MISMATCH' });
        }
        if (!user.emailVerifiedAt) {
          throw new DomainError(ErrorCode.FORBIDDEN, 403, { reason: 'EMAIL_NOT_VERIFIED' });
        }
        await tx.invitation.update({
          where: { id: invite.id },
          data: { status: 'ACCEPTED', acceptedById: userId },
        });
      }

      // Already a member → keep the current role (skipDuplicates also covers a concurrent join).
      const { count } = await tx.workspaceMember.createMany({
        data: [{ workspaceId: ws.id, userId, role: invite.role }],
        skipDuplicates: true,
      });
      const { role } = await tx.workspaceMember.findUniqueOrThrow({
        where: { workspaceId_userId: { workspaceId: ws.id, userId } },
        select: { role: true },
      });
      return { workspace: { ...ws, role }, alreadyMember: count === 0, role };
    });
    if (!result) throw notFound();
    return result;
  }

  /**
   * Locks the inviter's member row `FOR SHARE` and decides from it whether the invite is still
   * valid (`mayInvite`). The account's `deletedAt` is read in a new statement after the lock, so it
   * is the committed value: an account deletion removes the member rows in the same transaction,
   * so this only matters for a deleted account whose row was somehow left behind.
   */
  private async inviterMayStillInvite(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    invite: LockedInvitation,
  ): Promise<boolean> {
    const [member] = await tx.$queryRaw<{ role: WorkspaceRole }[]>`
      SELECT "role"::text AS "role" FROM "WorkspaceMember"
      WHERE "workspaceId" = ${workspaceId}::uuid AND "userId" = ${invite.invitedById}::uuid
      FOR SHARE`;
    if (!member) return false;
    const inviter = await tx.user.findUnique({
      where: { id: invite.invitedById },
      select: { deletedAt: true },
    });
    return !inviter?.deletedAt && mayInvite(member.role, invite.role);
  }
}
