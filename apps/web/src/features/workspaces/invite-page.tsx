import type { AcceptInvitationResult } from '@kora/shared';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { useLogout, useMe, useResendVerification } from '@/features/auth/api';
import { AuthCard } from '@/features/auth/components/auth-card';
import { FormAlert } from '@/features/auth/components/form-alert';
import { failureMessage } from '@/features/auth/form-errors';
import { ApiError } from '@/lib/api-client';
import { useAcceptInvitation, useInvitationPreview } from './api';
import { workspaceFailure } from './form-errors';

type Refusal = 'EMAIL_NOT_VERIFIED' | 'EMAIL_MISMATCH';

function refusalOf(err: unknown): Refusal | undefined {
  if (!(err instanceof ApiError) || err.status !== 403) return undefined;
  const reason = (err.details as { reason?: unknown } | undefined)?.reason;
  return reason === 'EMAIL_NOT_VERIFIED' || reason === 'EMAIL_MISMATCH' ? reason : undefined;
}

/** Public invitation page: preview, then sign in / register (returning here) and accept. */
export function InvitePage({ token }: { token: string }) {
  const { t } = useTranslation('workspace');
  const navigate = useNavigate();
  const preview = useInvitationPreview(token);
  const me = useMe();
  const accept = useAcceptInvitation();
  const logout = useLogout();
  const resend = useResendVerification();
  const [error, setError] = useState<unknown>(null);
  /** Set when the caller turned out to be a member already (their role is kept). */
  const [already, setAlready] = useState<AcceptInvitationResult | null>(null);

  if (preview.isPending) {
    return <p className="text-muted-foreground text-sm">{t('invitePage.loading')}</p>;
  }
  if (preview.error && !(preview.error instanceof ApiError && preview.error.status === 404)) {
    return (
      <div className="space-y-3">
        <FormAlert message={failureMessage(preview.error, t)} />
        <Button variant="outline" onClick={() => void preview.refetch()}>
          {t('invitePage.retry')}
        </Button>
      </div>
    );
  }
  if (!preview.data) {
    return (
      <div data-testid="invite-invalid" className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">{t('invitePage.invalid')}</h1>
        <p className="text-muted-foreground text-sm">{t('invitePage.invalidHint')}</p>
      </div>
    );
  }

  const { workspace, inviter, role } = preview.data;
  const next = `/invite/${token}`;
  const refusal = refusalOf(error);

  const open = (slug: string) =>
    navigate({ to: '/w/$workspaceSlug', params: { workspaceSlug: slug } });

  const join = async () => {
    setError(null);
    try {
      const joined = await accept.mutateAsync(token);
      if (joined.alreadyMember) setAlready(joined);
      else await open(joined.workspace.slug);
    } catch (err) {
      setError(err);
    }
  };

  const switchAccount = () =>
    logout.mutate(undefined, {
      onSuccess: () => void navigate({ to: '/login', search: { next } }),
    });

  return (
    <AuthCard
      title={t('invitePage.title')}
      description={t('invitePage.preview', { inviter: inviter.name, workspace: workspace.name })}
      testId="invite-page"
    >
      <p className="text-sm">{t('invitePage.role', { role: t(`roles.${role}`) })}</p>
      {me.isPending ? null : already ? (
        <div className="space-y-3">
          <p role="status" className="text-sm">
            {t('invitePage.alreadyMember', {
              workspace: already.workspace.name,
              role: t(`roles.${already.role}`),
            })}
          </p>
          <Button className="w-full" onClick={() => void open(already.workspace.slug)}>
            {t('invitePage.open')}
          </Button>
        </div>
      ) : me.data ? (
        <div className="space-y-3">
          {refusal === 'EMAIL_NOT_VERIFIED' ? (
            <div role="alert" className="space-y-2 rounded-md border p-3 text-sm">
              <p>{t('invitePage.unverified')}</p>
              {resend.isSuccess ? (
                <p role="status">{t('invitePage.resent')}</p>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={resend.isPending}
                  onClick={() => resend.mutate({ next })}
                >
                  {resend.isPending ? t('invitePage.resending') : t('invitePage.resend')}
                </Button>
              )}
            </div>
          ) : refusal === 'EMAIL_MISMATCH' ? (
            <div role="alert" className="space-y-2 rounded-md border p-3 text-sm">
              <p>{t('invitePage.mismatch')}</p>
              <Button
                variant="outline"
                size="sm"
                disabled={logout.isPending}
                onClick={switchAccount}
              >
                {t('invitePage.switch')}
              </Button>
            </div>
          ) : (
            <FormAlert message={error ? workspaceFailure(error, t) : null} />
          )}
          <Button className="w-full" disabled={accept.isPending} onClick={() => void join()}>
            {accept.isPending
              ? t('invitePage.joining')
              : t('invitePage.join', { name: workspace.name })}
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-muted-foreground text-sm">{t('invitePage.signedOut')}</p>
          <div className="flex gap-2">
            <Button asChild className="flex-1">
              <Link to="/login" search={{ next }}>
                {t('invitePage.signIn')}
              </Link>
            </Button>
            <Button asChild variant="outline" className="flex-1">
              <Link to="/register" search={{ next }}>
                {t('invitePage.register')}
              </Link>
            </Button>
          </div>
        </div>
      )}
    </AuthCard>
  );
}
