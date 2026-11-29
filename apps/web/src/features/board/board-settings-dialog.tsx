import {
  BOARD_NAME_MAX,
  createBoardSchema,
  type BoardDto,
  type BoardMemberDto,
  type BoardRole,
  type BoardVisibility,
  type UpdateBoardInput,
  type WorkspaceRole,
} from '@kora/shared';
import { useNavigate } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useMe } from '@/features/auth/api';
import { FormAlert } from '@/features/auth/components/form-alert';
import { SelectField } from '@/features/settings/native-select';
import { useMembers } from '@/features/workspaces/api';
import { isConfirmMismatch } from '@/features/workspaces/form-errors';
import type { BoardAbilities } from './abilities';
import {
  useArchiveBoard,
  useDeleteBoard,
  useRemoveBoardMember,
  useRestoreBoard,
  useSetBoardMember,
  useUpdateBoard,
} from './api';
import { boardFailure } from './errors';

const ROLES: BoardRole[] = ['ADMIN', 'MEMBER', 'VIEWER'];

/** The highest board role a workspace role can hold (contracts/permissions.md "Role ceiling"). */
export function roleCeiling(workspaceRole: WorkspaceRole): BoardRole {
  return workspaceRole === 'OWNER' || workspaceRole === 'ADMIN'
    ? 'ADMIN'
    : workspaceRole === 'MEMBER'
      ? 'MEMBER'
      : 'VIEWER';
}

/** Board roles up to and including `ceiling`; all of them when it is unknown. */
const rolesUpTo = (ceiling: BoardRole | undefined) =>
  ceiling ? ROLES.slice(ROLES.indexOf(ceiling)) : ROLES;

interface BoardSettingsDialogProps {
  board: BoardDto;
  members: BoardMemberDto[];
  /** The caller. */
  userId: string | undefined;
  abilities: BoardAbilities;
  /** The trigger button. */
  children: ReactNode;
}

/** The board's settings: rename and visibility, members, and archive / restore / delete. */
export function BoardSettingsDialog({
  board,
  members,
  userId,
  abilities,
  children,
}: BoardSettingsDialogProps) {
  const { t } = useTranslation('board');
  return (
    <Dialog>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('settings.title')}</DialogTitle>
          <DialogDescription>{t('settings.description', { name: board.name })}</DialogDescription>
        </DialogHeader>
        {abilities.settings ? <GeneralSection board={board} /> : null}
        {abilities.manageMembers ? (
          <MembersSection board={board} members={members} userId={userId} />
        ) : null}
        {abilities.lifecycle ? <LifecycleSection board={board} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3 border-t pt-4 first-of-type:border-t-0 first-of-type:pt-0">
      <h3 className="text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function GeneralSection({ board }: { board: BoardDto }) {
  const { t } = useTranslation('board');
  const update = useUpdateBoard(board.id);
  const [name, setName] = useState(board.name);
  const [visibility, setVisibility] = useState<BoardVisibility>(board.visibility);
  const [error, setError] = useState<string | null>(null);
  const [nameProblem, setNameProblem] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const parsed = createBoardSchema.shape.name.safeParse(name);
    if (!parsed.success) {
      const tooLong = parsed.error.issues.some((issue) => issue.code === 'too_big');
      setNameProblem(
        tooLong
          ? t('settings.errors.nameTooLong', { max: BOARD_NAME_MAX })
          : t('settings.errors.nameRequired'),
      );
      return;
    }
    setNameProblem(null);
    const patch: UpdateBoardInput = {
      ...(parsed.data !== board.name ? { name: parsed.data } : {}),
      ...(visibility !== board.visibility ? { visibility } : {}),
    };
    if (Object.keys(patch).length === 0) return;
    try {
      const saved = await update.mutateAsync(patch);
      setName(saved.name);
      toast.success(t('settings.saved'));
    } catch (err) {
      setError(boardFailure(err, t));
    }
  };

  return (
    <Section title={t('settings.general')}>
      <form onSubmit={(event) => void submit(event)} noValidate className="space-y-3">
        <FormAlert message={error} />
        <div className="space-y-2">
          <Label htmlFor="board-name">{t('settings.name')}</Label>
          <Input
            id="board-name"
            value={name}
            aria-invalid={nameProblem ? true : undefined}
            aria-describedby={nameProblem ? 'board-name-error' : undefined}
            onChange={(event) => setName(event.target.value)}
          />
          {nameProblem ? (
            <p id="board-name-error" role="alert" className="text-destructive text-sm">
              {nameProblem}
            </p>
          ) : null}
        </div>
        <SelectField
          label={t('settings.visibility')}
          value={visibility}
          onChange={(event) => setVisibility(event.target.value as BoardVisibility)}
        >
          <option value="PRIVATE">{t('visibility.PRIVATE')}</option>
          <option value="WORKSPACE">{t('visibility.WORKSPACE')}</option>
        </SelectField>
        <p className="text-muted-foreground text-xs">
          {t(`settings.visibilityHint.${visibility}`)}
        </p>
        <Button type="submit" disabled={update.isPending}>
          {update.isPending ? t('settings.saving') : t('settings.save')}
        </Button>
      </form>
    </Section>
  );
}

function memberFailure(err: unknown, t: TFunction): string {
  const fe = (err as { details?: { fieldErrors?: Record<string, string[]> } } | null)?.details
    ?.fieldErrors;
  if (fe?.userId?.includes('NOT_WORKSPACE_MEMBER'))
    return t('board:settings.members.errors.notMember');
  if (fe?.role?.includes('ROLE_ABOVE_CEILING'))
    return t('board:settings.members.errors.aboveCeiling');
  return boardFailure(err, t);
}

function MembersSection({
  board,
  members,
  userId,
}: {
  board: BoardDto;
  members: BoardMemberDto[];
  userId: string | undefined;
}) {
  const { t } = useTranslation('board');
  const workspaceMembers = useMembers(board.workspaceId);
  const setMember = useSetBoardMember(board.id);
  const removeMember = useRemoveBoardMember(board.id);
  const [error, setError] = useState<string | null>(null);
  const [candidateId, setCandidateId] = useState('');
  const [role, setRole] = useState<BoardRole>('MEMBER');

  const ceilings = new Map(
    (workspaceMembers.data ?? []).map((m) => [m.userId, roleCeiling(m.role)] as const),
  );
  const onBoard = new Set(members.map((m) => m.userId));
  const candidates = (workspaceMembers.data ?? []).filter((m) => !onBoard.has(m.userId));
  const candidate = candidates.find((m) => m.userId === candidateId);
  const addRoles = rolesUpTo(candidate ? roleCeiling(candidate.role) : undefined);
  const busy = setMember.isPending || removeMember.isPending;

  const run = async (action: Promise<unknown>) => {
    setError(null);
    try {
      await action;
    } catch (err) {
      setError(memberFailure(err, t));
    }
  };

  return (
    <Section title={t('settings.members.title')}>
      <FormAlert message={error} />
      <ul className="space-y-2" aria-label={t('settings.members.title')}>
        {members.map((m) => {
          const editable = !m.implicit && m.userId !== userId;
          return (
            <li
              key={m.userId}
              data-testid={`board-member-${m.userId}`}
              className="flex items-center gap-2 text-sm"
            >
              <span className="min-w-0 flex-1 truncate">
                {m.name}
                {m.userId === userId ? (
                  <span className="text-muted-foreground"> {t('settings.members.you')}</span>
                ) : null}
              </span>
              {editable ? (
                <>
                  <select
                    aria-label={t('settings.members.roleFor', { name: m.name })}
                    value={m.role}
                    disabled={busy}
                    onChange={(event) =>
                      void run(
                        setMember.mutateAsync({
                          userId: m.userId,
                          role: event.target.value as BoardRole,
                        }),
                      )
                    }
                    className="border-input h-8 rounded-md border bg-transparent px-2 text-sm"
                  >
                    {rolesUpTo(ceilings.get(m.userId)).map((value) => (
                      <option key={value} value={value}>
                        {t(`roles.${value}`)}
                      </option>
                    ))}
                  </select>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    aria-label={t('settings.members.remove', { name: m.name })}
                    onClick={() => void run(removeMember.mutateAsync(m.userId))}
                  >
                    {t('settings.members.removeButton')}
                  </Button>
                </>
              ) : (
                <span className="text-muted-foreground">
                  {t(`roles.${m.role}`)}
                  {m.implicit ? ` · ${t('settings.members.implicit')}` : ''}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {candidates.length > 0 ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!candidate) return;
            const chosen = addRoles.includes(role) ? role : addRoles[0]!;
            void run(
              setMember.mutateAsync({ userId: candidate.userId, role: chosen }).then(() => {
                setCandidateId('');
              }),
            );
          }}
        >
          <div className="min-w-40 flex-1">
            <SelectField
              label={t('settings.members.add')}
              value={candidateId}
              onChange={(event) => setCandidateId(event.target.value)}
            >
              <option value="">{t('settings.members.choose')}</option>
              {candidates.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.name}
                </option>
              ))}
            </SelectField>
          </div>
          <SelectField
            label={t('settings.members.role')}
            value={addRoles.includes(role) ? role : addRoles[0]}
            onChange={(event) => setRole(event.target.value as BoardRole)}
          >
            {addRoles.map((value) => (
              <option key={value} value={value}>
                {t(`roles.${value}`)}
              </option>
            ))}
          </SelectField>
          <Button type="submit" disabled={!candidate || busy}>
            {t('settings.members.addButton')}
          </Button>
        </form>
      ) : null}
    </Section>
  );
}

function LifecycleSection({ board }: { board: BoardDto }) {
  const { t } = useTranslation('board');
  const navigate = useNavigate();
  const { data: me } = useMe();
  const archive = useArchiveBoard(board.id);
  const restore = useRestoreBoard(board.id);
  const slug = me?.workspaces.find((w) => w.id === board.workspaceId)?.slug;
  const del = useDeleteBoard(board.id, () =>
    slug
      ? navigate({ to: '/w/$workspaceSlug', params: { workspaceSlug: slug } })
      : navigate({ to: '/' }),
  );
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'archive' | 'delete' | null>(null);
  const [typed, setTyped] = useState('');
  const archived = board.archivedAt !== null;
  const pending = archive.isPending || del.isPending;

  const close = () => {
    if (pending) return;
    setConfirming(null);
    setTyped('');
    setError(null);
  };

  const doArchive = async () => {
    setError(null);
    try {
      await archive.mutateAsync();
      setConfirming(null);
    } catch (err) {
      setError(boardFailure(err, t));
    }
  };
  const doRestore = async () => {
    setError(null);
    try {
      await restore.mutateAsync();
    } catch (err) {
      setError(boardFailure(err, t));
    }
  };
  const doDelete = async () => {
    setError(null);
    try {
      await del.mutateAsync({ confirm: typed });
    } catch (err) {
      setError(isConfirmMismatch(err) ? t('settings.delete.mismatch') : boardFailure(err, t));
    }
  };

  return (
    <Section title={t('settings.danger')}>
      <FormAlert message={confirming ? null : error} />
      <div className="flex flex-wrap gap-2">
        {archived ? (
          <Button variant="outline" disabled={restore.isPending} onClick={() => void doRestore()}>
            {t('settings.restore.button')}
          </Button>
        ) : (
          <Button variant="outline" onClick={() => setConfirming('archive')}>
            {t('settings.archive.button')}
          </Button>
        )}
        <Button variant="destructive" onClick={() => setConfirming('delete')}>
          {t('settings.delete.button')}
        </Button>
      </div>
      <AlertDialog open={confirming === 'archive'} onOpenChange={(open) => !open && close()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('settings.archive.title', { name: board.name })}</AlertDialogTitle>
            <AlertDialogDescription>{t('settings.archive.description')}</AlertDialogDescription>
          </AlertDialogHeader>
          <FormAlert message={error} />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>{t('settings.cancel')}</AlertDialogCancel>
            <Button variant="destructive" disabled={pending} onClick={() => void doArchive()}>
              {t('settings.archive.confirm')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={confirming === 'delete'} onOpenChange={(open) => !open && close()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('settings.delete.title', { name: board.name })}</AlertDialogTitle>
            <AlertDialogDescription>{t('settings.delete.description')}</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            <Label htmlFor="delete-board-confirm">{t('settings.delete.confirmLabel')}</Label>
            <Input
              id="delete-board-confirm"
              value={typed}
              autoComplete="off"
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
          <FormAlert message={error} />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>{t('settings.cancel')}</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={pending || typed !== board.name}
              onClick={() => void doDelete()}
            >
              {del.isPending ? t('settings.delete.working') : t('settings.delete.confirm')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}
