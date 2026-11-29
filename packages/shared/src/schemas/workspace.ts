import { z } from 'zod';
import { WORKSPACE_NAME_MAX } from '../constants';
import type { WorkspaceRole } from '../permissions';
import { emailSchema } from './auth';

const name = z.string().trim().min(1).max(WORKSPACE_NAME_MAX);

const workspaceRole = z.enum([
  'OWNER',
  'ADMIN',
  'MEMBER',
  'VIEWER',
] as const satisfies readonly WorkspaceRole[]);
/** OWNER cannot be invited directly; ownership is granted by promotion or transfer. */
const invitableRole = z.enum([
  'ADMIN',
  'MEMBER',
  'VIEWER',
] as const satisfies readonly WorkspaceRole[]);

export const createWorkspaceSchema = z.object({ name });
export type CreateWorkspaceInput = z.infer<typeof createWorkspaceSchema>;

export const updateWorkspaceSchema = z.strictObject({ name });
export type UpdateWorkspaceInput = z.infer<typeof updateWorkspaceSchema>;

export const deleteWorkspaceSchema = z.object({ confirm: z.string() });
export type DeleteWorkspaceInput = z.infer<typeof deleteWorkspaceSchema>;

export const updateMemberRoleSchema = z.object({ role: workspaceRole });
export type UpdateMemberRoleInput = z.infer<typeof updateMemberRoleSchema>;

/** `email` absent = a shareable link invite. */
export const createInvitationSchema = z.object({
  email: emailSchema.optional(),
  role: invitableRole,
});
export type CreateInvitationInput = z.infer<typeof createInvitationSchema>;

export type InvitationStatus = 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  role: WorkspaceRole;
}

export interface WorkspaceDetail extends WorkspaceSummary {
  createdAt: string;
  memberCount: number;
}

export interface WorkspaceMemberDto {
  userId: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  role: WorkspaceRole;
  joinedAt: string;
}

export interface InvitationDto {
  id: string;
  /** null = link invite */
  email: string | null;
  role: WorkspaceRole;
  status: InvitationStatus;
  expiresAt: string;
  invitedBy: { id: string; name: string };
}

/** `POST /invitations/:token/accept`: an existing member keeps their role (`alreadyMember`). */
export interface AcceptInvitationResult {
  workspace: WorkspaceSummary;
  alreadyMember: boolean;
  /** The caller's role in the workspace now (`workspace.role`). */
  role: WorkspaceRole;
}

export interface InvitationPreview {
  workspace: { name: string };
  inviter: { name: string };
  role: WorkspaceRole;
  kind: 'email' | 'link';
}
