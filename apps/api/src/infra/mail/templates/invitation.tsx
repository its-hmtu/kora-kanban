import type { Locale } from '@kora/shared';
import { Button, Heading, Text } from '@react-email/components';
import en from '../../../common/i18n/messages/en.json';
import { format, pick, type Dictionary } from './i18n';
import { EmailLayout } from './layout';

/** Roles an invitation can grant (OWNER is never invited). */
export type InvitationRole = 'ADMIN' | 'MEMBER' | 'VIEWER';

export interface InvitationProps {
  workspaceName: string;
  inviterName: string;
  role: InvitationRole;
  /** `${APP_URL}/invite/<token>` */
  url: string;
  locale: Locale;
}

type InvitationStrings = typeof en.email.invitation;

const strings: Dictionary<InvitationStrings> = { en: en.email.invitation };

/** Sent for an email invitation (`POST /workspaces/:wid/invitations` with `email`). */
export function Invitation({ workspaceName, inviterName, role, url, locale }: InvitationProps) {
  const t = pick(strings, locale);
  const values = { workspaceName, inviterName, role: t.roles[role] };
  const subject = format(t.subject, values);
  return (
    <EmailLayout locale={locale} preview={subject} footer={t.footer}>
      <Heading as="h1">{format(t.heading, values)}</Heading>
      <Text>{format(t.body, values)}</Text>
      <Button
        href={url}
        style={{ backgroundColor: '#18181b', color: '#ffffff', padding: '10px 16px' }}
      >
        {t.cta}
      </Button>
      <Text>{t.fallback}</Text>
      <Text>{url}</Text>
      <Text>{t.expiry}</Text>
    </EmailLayout>
  );
}

export const invitation = {
  /** Names are user-controlled: whitespace runs (newlines included) collapse to one space. */
  subject: (props: Omit<InvitationProps, 'locale'>, locale: Locale) =>
    format(pick(strings, locale).subject, {
      inviterName: props.inviterName,
      workspaceName: props.workspaceName,
    })
      .replace(/\s+/g, ' ')
      .trim(),
  render: (props: Omit<InvitationProps, 'locale'>, locale: Locale) => (
    <Invitation {...props} locale={locale} />
  ),
};
