import {
  hasWorkspacePermission,
  type WorkspaceMemberDto,
  type WorkspaceRole,
  type WorkspaceSummary,
} from '@kora/shared';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useMe } from '@/features/auth/api';
import { useLeaveWorkspace, useMembers, useRemoveMember, useUpdateMemberRole } from './api';
import { memberFailure } from './form-errors';

const ROLES: WorkspaceRole[] = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'];

/**
 * Members with the controls the caller's role allows: Admins cannot touch Owners or grant Owner
 * (only `workspace.owners.manage` can), and nobody edits their own row; instead everyone can
 * leave. The API enforces all of it again; this only hides what would be refused.
 */
export function MembersTable({ workspace }: { workspace: WorkspaceSummary }) {
  const { t } = useTranslation('workspace');
  const { data: me } = useMe();
  const members = useMembers(workspace.id);
  const changeRole = useUpdateMemberRole(workspace.id);
  const [error, setError] = useState<string | null>(null);

  const canManage = hasWorkspacePermission(workspace.role, 'workspace.members.manage');
  const canManageOwners = hasWorkspacePermission(workspace.role, 'workspace.owners.manage');
  const roleOptions = ROLES.filter((role) => role !== 'OWNER' || canManageOwners);
  const selfId = me?.user.id;
  const isManageable = (m: WorkspaceMemberDto) =>
    canManage && m.userId !== selfId && (m.role !== 'OWNER' || canManageOwners);

  const onRoleChange = async (userId: string, role: WorkspaceRole) => {
    setError(null);
    try {
      await changeRole.mutateAsync({ userId, role });
    } catch (err) {
      setError(memberFailure(err, t));
    }
  };

  return (
    <section className="space-y-3" aria-labelledby="members-heading">
      <h2 id="members-heading" className="text-lg font-semibold">
        {t('members.title')}
      </h2>
      {error ? (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      ) : null}
      {members.isPending ? (
        <p className="text-muted-foreground text-sm">{t('members.loading')}</p>
      ) : members.isError ? (
        // Never a silently empty table: e.g. a member removed meanwhile gets a 404 here.
        <div className="space-y-2">
          <p role="alert" className="text-destructive text-sm">
            {t('members.loadFailed')}
          </p>
          <Button variant="outline" size="sm" onClick={() => void members.refetch()}>
            {t('members.retry')}
          </Button>
        </div>
      ) : (
        <MembersRows
          workspace={workspace}
          members={members.data}
          selfId={selfId}
          isManageable={isManageable}
          roleOptions={roleOptions}
          rolePending={changeRole.isPending}
          onRoleChange={(userId, role) => void onRoleChange(userId, role)}
          onError={setError}
        />
      )}
    </section>
  );
}

interface MembersRowsProps {
  workspace: WorkspaceSummary;
  members: WorkspaceMemberDto[];
  selfId: string | undefined;
  isManageable: (m: WorkspaceMemberDto) => boolean;
  roleOptions: WorkspaceRole[];
  rolePending: boolean;
  onRoleChange: (userId: string, role: WorkspaceRole) => void;
  onError: (message: string | null) => void;
}

function MembersRows({
  workspace,
  members,
  selfId,
  isManageable,
  roleOptions,
  rolePending,
  onRoleChange,
  onError,
}: MembersRowsProps) {
  const { t } = useTranslation('workspace');
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-muted-foreground border-b text-left">
          <th className="py-2 font-medium">{t('members.name')}</th>
          <th className="py-2 font-medium">{t('members.role')}</th>
          <th className="py-2">
            <span className="sr-only">{t('members.actions')}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {members.map((m) => (
          <tr key={m.userId} data-testid={`member-${m.userId}`} className="border-b">
            <td className="py-2">
              <div className="font-medium">
                {m.name}
                {m.userId === selfId ? (
                  <span className="text-muted-foreground"> {t('members.you')}</span>
                ) : null}
              </div>
              <div className="text-muted-foreground">{m.email}</div>
            </td>
            <td className="py-2">
              {isManageable(m) ? (
                <select
                  aria-label={t('members.roleFor', { name: m.name })}
                  value={m.role}
                  disabled={rolePending}
                  onChange={(event) => onRoleChange(m.userId, event.target.value as WorkspaceRole)}
                  className="border-input h-8 rounded-md border bg-transparent px-2 text-sm"
                >
                  {roleOptions.map((role) => (
                    <option key={role} value={role}>
                      {t(`roles.${role}`)}
                    </option>
                  ))}
                </select>
              ) : (
                t(`roles.${m.role}`)
              )}
            </td>
            <td className="py-2 text-right">
              {m.userId === selfId ? (
                <LeaveButton workspace={workspace} onError={onError} />
              ) : isManageable(m) ? (
                <RemoveButton wid={workspace.id} member={m} onError={onError} />
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface ConfirmProps {
  trigger: string;
  title: string;
  description: string;
  confirm: string;
  working: string;
  cancel: string;
  pending: boolean;
  onConfirm: () => Promise<void>;
}

/** Destructive confirmation; stays open while the request runs and closes once it settles. */
function ConfirmAction(props: ConfirmProps) {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={(next) => !props.pending && setOpen(next)}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size="sm">
          {props.trigger}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{props.title}</AlertDialogTitle>
          <AlertDialogDescription>{props.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={props.pending}>{props.cancel}</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={props.pending}
            onClick={() => {
              void props.onConfirm().finally(() => setOpen(false));
            }}
          >
            {props.pending ? props.working : props.confirm}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function RemoveButton({
  wid,
  member,
  onError,
}: {
  wid: string;
  member: WorkspaceMemberDto;
  onError: (message: string | null) => void;
}) {
  const { t } = useTranslation('workspace');
  const remove = useRemoveMember(wid);
  return (
    <ConfirmAction
      trigger={t('members.remove.button', { name: member.name })}
      title={t('members.remove.title', { name: member.name })}
      description={t('members.remove.description')}
      confirm={t('members.remove.confirm')}
      working={t('members.remove.working')}
      cancel={t('members.remove.cancel')}
      pending={remove.isPending}
      onConfirm={async () => {
        onError(null);
        try {
          await remove.mutateAsync(member.userId);
        } catch (err) {
          onError(memberFailure(err, t));
        }
      }}
    />
  );
}

function LeaveButton({
  workspace,
  onError,
}: {
  workspace: WorkspaceSummary;
  onError: (message: string | null) => void;
}) {
  const { t } = useTranslation('workspace');
  const navigate = useNavigate();
  const { data: me } = useMe();
  const leave = useLeaveWorkspace(workspace.id, me?.user.id ?? '', () => navigate({ to: '/' }));
  return (
    <ConfirmAction
      trigger={t('members.leave.button')}
      title={t('members.leave.title')}
      description={t('members.leave.description')}
      confirm={t('members.leave.confirm')}
      working={t('members.leave.working')}
      cancel={t('members.leave.cancel')}
      pending={leave.isPending}
      onConfirm={async () => {
        onError(null);
        try {
          await leave.mutateAsync();
        } catch (err) {
          onError(memberFailure(err, t));
        }
      }}
    />
  );
}
