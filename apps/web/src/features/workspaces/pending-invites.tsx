import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { useInvitations, useRevokeInvitation } from './api';
import { workspaceFailure } from './form-errors';

/** Open invitations of a workspace with revoke; shown only to those who may invite. */
export function PendingInvites({ wid }: { wid: string }) {
  const { t, i18n } = useTranslation('workspace');
  const invitations = useInvitations(wid);
  const revoke = useRevokeInvitation(wid);
  const [error, setError] = useState<string | null>(null);
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' });

  const onRevoke = async (id: string) => {
    setError(null);
    try {
      await revoke.mutateAsync(id);
    } catch (err) {
      setError(workspaceFailure(err, t));
    }
  };

  const pending = (invitations.data ?? []).filter((i) => i.status === 'PENDING');
  return (
    <section data-testid="pending-invites" className="space-y-3" aria-labelledby="pending-heading">
      <h2 id="pending-heading" className="text-lg font-semibold">
        {t('pending.title')}
      </h2>
      {error ? (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      ) : null}
      {invitations.isSuccess && pending.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('pending.empty')}</p>
      ) : null}
      <ul className="divide-y text-sm">
        {pending.map((invite) => (
          <li key={invite.id} className="flex items-center gap-3 py-2">
            <span className="font-medium">{invite.email ?? t('pending.link')}</span>
            <span className="text-muted-foreground">{t(`roles.${invite.role}`)}</span>
            <span className="text-muted-foreground">
              {t('pending.expires', { date: date.format(new Date(invite.expiresAt)) })}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto"
              disabled={revoke.isPending}
              aria-label={
                invite.email ? t('pending.revoke', { who: invite.email }) : t('pending.revokeLink')
              }
              onClick={() => void onRevoke(invite.id)}
            >
              {t('pending.revokeButton')}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
