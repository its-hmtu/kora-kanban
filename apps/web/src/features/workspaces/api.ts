import type {
  AcceptInvitationResult,
  CreateInvitationInput,
  CreateWorkspaceInput,
  DeleteWorkspaceInput,
  InvitationDto,
  InvitationPreview,
  UpdateMemberRoleInput,
  UpdateWorkspaceInput,
  WorkspaceDetail,
  WorkspaceMemberDto,
  WorkspaceSummary,
} from '@kora/shared';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import { meQueryKey, type Me } from '@/lib/me';

/** These mutations' errors are rendered by their forms/dialogs, so the global error toast is skipped. */
const INLINE = { inlineErrors: true } as const;

export const workspacesKey = ['workspaces'] as const;
export const workspaceKey = (wid: string) => ['workspace', wid] as const;
export const membersKey = (wid: string) => ['workspace', wid, 'members'] as const;
export const invitationsKey = (wid: string) => ['workspace', wid, 'invitations'] as const;

/**
 * The workspace list lives in `GET /me` too (the sidebar and the slug lookup read it), so every
 * change that adds, removes or renames a membership refreshes both. Returned so a caller that
 * awaits the mutation sees the fresh profile.
 */
function refreshMemberships(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: workspacesKey }),
    queryClient.invalidateQueries({ queryKey: meQueryKey }),
  ]);
}

export function useWorkspaces() {
  return useQuery({
    queryKey: workspacesKey,
    queryFn: () => apiFetch<WorkspaceSummary[]>('/workspaces'),
  });
}

export function useWorkspace(wid: string) {
  return useQuery({
    queryKey: workspaceKey(wid),
    queryFn: () => apiFetch<WorkspaceDetail>(`/workspaces/${wid}`),
  });
}

export function useCreateWorkspace() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: INLINE,
    mutationFn: (input: CreateWorkspaceInput) =>
      apiFetch<WorkspaceDetail>('/workspaces', { method: 'POST', body: input }),
    onSuccess: () => refreshMemberships(queryClient),
  });
}

export function useRenameWorkspace(wid: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: INLINE,
    mutationFn: (input: UpdateWorkspaceInput) =>
      apiFetch<WorkspaceDetail>(`/workspaces/${wid}`, { method: 'PATCH', body: input }),
    onSuccess: async () => {
      await Promise.all([
        refreshMemberships(queryClient),
        queryClient.invalidateQueries({ queryKey: workspaceKey(wid), exact: true }),
      ]);
    },
  });
}

/** Lets the slug layout tell "being deleted from here" apart from "not a member". */
export const deleteWorkspaceMutationKey = ['workspace', 'delete'] as const;

/**
 * The profile is updated in place (not refetched), so a following navigation to `/` sees the
 * remaining workspaces; the workspace's cached data is dropped rather than refetched, which would
 * 404. `onDeleted` runs while the mutation is still pending, so the layout (which keeps showing
 * the deleted workspace until the mutation settles) never flashes a not-found view.
 */
export function useDeleteWorkspace(wid: string, onDeleted?: () => unknown) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: deleteWorkspaceMutationKey,
    meta: INLINE,
    mutationFn: (input: DeleteWorkspaceInput) =>
      apiFetch<void>(`/workspaces/${wid}`, { method: 'DELETE', body: input }),
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: workspaceKey(wid) });
      queryClient.setQueryData<Me>(meQueryKey, (me) =>
        me ? { ...me, workspaces: me.workspaces.filter((w) => w.id !== wid) } : me,
      );
      queryClient.removeQueries({ queryKey: workspacesKey });
      await onDeleted?.();
    },
  });
}

export function useMembers(wid: string) {
  return useQuery({
    queryKey: membersKey(wid),
    queryFn: () => apiFetch<WorkspaceMemberDto[]>(`/workspaces/${wid}/members`),
  });
}

/** A role change may be the caller's own, so the profile (which carries `role`) is refreshed too. */
export function useUpdateMemberRole(wid: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: INLINE,
    mutationFn: ({ userId, ...input }: UpdateMemberRoleInput & { userId: string }) =>
      apiFetch<WorkspaceMemberDto>(`/workspaces/${wid}/members/${userId}`, {
        method: 'PATCH',
        body: input,
      }),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: membersKey(wid) }),
        queryClient.invalidateQueries({ queryKey: meQueryKey }),
      ]),
  });
}

/** Lets the slug layout tell "leaving from here" apart from "not a member". */
export const leaveWorkspaceMutationKey = ['workspace', 'leave'] as const;

/**
 * Leaving removes the caller's own membership. Like `useDeleteWorkspace`, the profile is updated
 * in place and `onLeft` runs while the mutation is still pending, so the layout (which keeps
 * showing the workspace until the mutation settles) never flashes a not-found view.
 */
export function useLeaveWorkspace(wid: string, userId: string, onLeft?: () => unknown) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: leaveWorkspaceMutationKey,
    meta: INLINE,
    mutationFn: () => apiFetch<void>(`/workspaces/${wid}/members/${userId}`, { method: 'DELETE' }),
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: workspaceKey(wid) });
      queryClient.setQueryData<Me>(meQueryKey, (me) =>
        me ? { ...me, workspaces: me.workspaces.filter((w) => w.id !== wid) } : me,
      );
      queryClient.removeQueries({ queryKey: workspacesKey });
      await onLeft?.();
    },
  });
}

/** Removing a member other than yourself (leaving is `useLeaveWorkspace`). */
export function useRemoveMember(wid: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: INLINE,
    mutationFn: (userId: string) =>
      apiFetch<void>(`/workspaces/${wid}/members/${userId}`, { method: 'DELETE' }),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: membersKey(wid) }),
        refreshMemberships(queryClient),
      ]),
  });
}

export function useInvitations(wid: string) {
  return useQuery({
    queryKey: invitationsKey(wid),
    queryFn: () => apiFetch<InvitationDto[]>(`/workspaces/${wid}/invitations`),
  });
}

/** Resolves the invitation and its shareable `url` (the token is only ever shown once). */
export function useCreateInvitation(wid: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: INLINE,
    mutationFn: (input: CreateInvitationInput) =>
      apiFetch<{ invitation: InvitationDto; url: string }>(`/workspaces/${wid}/invitations`, {
        method: 'POST',
        body: input,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: invitationsKey(wid) }),
  });
}

export function useRevokeInvitation(wid: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: INLINE,
    mutationFn: (invitationId: string) =>
      apiFetch<void>(`/workspaces/${wid}/invitations/${invitationId}`, { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: invitationsKey(wid) }),
  });
}

/**
 * Takes the invitation token; resolves the workspace and whether the caller was already a member
 * (who keeps their role). The caller navigates to it.
 */
export function useAcceptInvitation() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: INLINE,
    mutationFn: (token: string) =>
      apiFetch<AcceptInvitationResult>(`/invitations/${token}/accept`, { method: 'POST' }),
    onSuccess: () => refreshMemberships(queryClient),
  });
}

/** Public preview of an invitation. A 404 (unknown, expired or revoked) is not retried. */
export function useInvitationPreview(token: string) {
  return useQuery({
    queryKey: ['invitation', token] as const,
    queryFn: () => apiFetch<InvitationPreview>(`/invitations/${token}`, { redirectOn401: false }),
  });
}
