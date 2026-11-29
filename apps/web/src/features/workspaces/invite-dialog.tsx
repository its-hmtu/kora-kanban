import {
  createInvitationSchema,
  hasWorkspacePermission,
  type WorkspaceRole,
  type WorkspaceSummary,
} from '@kora/shared';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SelectField } from '@/features/settings/native-select';
import { useCreateInvitation } from './api';
import { inviteFailure } from './form-errors';

type Mode = 'email' | 'link';

/** Invite by email (the API sends the mail) or create a shareable link and copy it. */
export function InviteDialog({ workspace }: { workspace: WorkspaceSummary }) {
  const { t } = useTranslation('workspace');
  const create = useCreateInvitation(workspace.id);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>('email');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'ADMIN' | 'MEMBER' | 'VIEWER'>('MEMBER');
  const [error, setError] = useState<string | null>(null);
  const canInviteAdmin = hasWorkspacePermission(workspace.role, 'workspace.members.inviteAdmin');

  const reset = () => {
    setMode('email');
    setEmail('');
    setRole('MEMBER');
    setError(null);
  };

  const submit = async (event: { preventDefault(): void }) => {
    event.preventDefault();
    setError(null);
    const parsed = createInvitationSchema.safeParse(mode === 'email' ? { email, role } : { role });
    if (!parsed.success) {
      setError(t('errors.invalidEmail'));
      return;
    }
    try {
      const { url } = await create.mutateAsync(parsed.data);
      if (mode === 'email') {
        toast.success(t('invite.sent', { email: parsed.data.email }));
      } else {
        try {
          await navigator.clipboard.writeText(url);
          toast.success(t('invite.copied'));
        } catch {
          // Clipboard access can be refused; the link was created, so hand it over in the dialog.
          setError(t('invite.copyFailed', { url }));
          return;
        }
      }
      setOpen(false);
      reset();
    } catch (err) {
      setError(inviteFailure(err, t));
    }
  };

  const roles = (['ADMIN', 'MEMBER', 'VIEWER'] as const).filter(
    (r) => r !== 'ADMIN' || canInviteAdmin,
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (create.isPending) return;
        setOpen(next);
        if (!next) reset();
      }}
    >
      <DialogTrigger asChild>
        <Button>{t('invite.open')}</Button>
      </DialogTrigger>
      <DialogContent>
        <form onSubmit={(event) => void submit(event)} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>{t('invite.title')}</DialogTitle>
            <DialogDescription>{t('invite.description')}</DialogDescription>
          </DialogHeader>
          <div className="flex gap-2">
            {(['email', 'link'] as const).map((m) => (
              <Button
                key={m}
                type="button"
                size="sm"
                variant={mode === m ? 'default' : 'outline'}
                aria-pressed={mode === m}
                onClick={() => {
                  setMode(m);
                  setError(null);
                }}
              >
                {t(m === 'email' ? 'invite.modeEmail' : 'invite.modeLink')}
              </Button>
            ))}
          </div>
          {mode === 'email' ? (
            <div className="space-y-2">
              <Label htmlFor="invite-email">{t('invite.email')}</Label>
              <Input
                id="invite-email"
                type="email"
                autoComplete="off"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </div>
          ) : null}
          <SelectField
            label={t('invite.role')}
            value={role}
            onChange={(event) => setRole(event.target.value as WorkspaceRole as typeof role)}
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {t(`roles.${r}`)}
              </option>
            ))}
          </SelectField>
          {error ? (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="submit" disabled={create.isPending}>
              {mode === 'email'
                ? create.isPending
                  ? t('invite.sending')
                  : t('invite.send')
                : create.isPending
                  ? t('invite.copying')
                  : t('invite.copy')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
