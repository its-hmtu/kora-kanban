import { render } from '@react-email/render';
import { describe, expect, it } from 'vitest';
import en from '../../../common/i18n/messages/en.json';
import { templates } from './index';

const props = { name: 'Ada', url: 'https://kora.test/x?token=abc' };

async function renderEmail(name: 'verify-email' | 'reset-password', locale: 'en' | 'vi' = 'en') {
  const element = templates[name].render(props, locale);
  return {
    subject: templates[name].subject(props, locale),
    html: await render(element),
    text: await render(element, { plainText: true }),
  };
}

describe('email templates', () => {
  it('verify-email: English strings from en.json, greeting, link and button', async () => {
    const { subject, html, text } = await renderEmail('verify-email');
    expect(subject).toBe(en.email.verifyEmail.subject);
    expect(html).toContain('lang="en"');
    expect(html).toContain('href="https://kora.test/x?token=abc"');
    expect(text).toContain('Hi Ada,');
    expect(text).toContain(en.email.verifyEmail.body);
    expect(text).toContain(en.email.layout.footer);
    expect(text).toMatchSnapshot();
  });

  it('reset-password: English strings from en.json, greeting, link and button', async () => {
    const { subject, html, text } = await renderEmail('reset-password');
    expect(subject).toBe(en.email.resetPassword.subject);
    expect(html).toContain('lang="en"');
    expect(html).toContain('href="https://kora.test/x?token=abc"');
    expect(text).toContain('Hi Ada,');
    expect(text).toContain(en.email.resetPassword.body);
    expect(text).toContain(en.email.resetPassword.ignore);
    expect(text).toMatchSnapshot();
  });

  it('falls back to English for a locale without strings, but keeps the document language', async () => {
    const { subject, html } = await renderEmail('reset-password', 'vi');
    expect(subject).toBe(en.email.resetPassword.subject);
    expect(html).toContain('lang="vi"');
  });

  it('invitation: workspace, inviter and localized role, the accept link and the expiry', async () => {
    const props = {
      workspaceName: 'Acme',
      inviterName: 'Ada',
      role: 'ADMIN' as const,
      url: 'https://kora.test/invite/abc',
    };
    const element = templates.invitation.render(props, 'en');
    const html = await render(element);
    const text = await render(element, { plainText: true });
    expect(templates.invitation.subject(props, 'en')).toBe('Ada invited you to Acme on Kora');
    expect(html).toContain('lang="en"');
    expect(html).toContain('href="https://kora.test/invite/abc"');
    expect(text).toContain('Ada invited you to join the Acme workspace on Kora as an Admin.');
    expect(text).toContain(en.email.invitation.expiry);
    // The invitee may have no Kora account: not the account-activity footer.
    expect(text).toContain(en.email.invitation.footer);
    expect(text).not.toContain(en.email.layout.footer);
    expect(text).toMatchSnapshot();
  });

  it('invitation: escapes user-controlled names and keeps the subject on one line', async () => {
    const props = {
      workspaceName: 'Evil\r\nBcc: x@example.com',
      inviterName: '<script>x</script>',
      role: 'MEMBER' as const,
      url: 'https://kora.test/invite/abc',
    };
    expect(await render(templates.invitation.render(props, 'en'))).not.toContain(
      '<script>x</script>',
    );
    expect(templates.invitation.subject(props, 'en')).toBe(
      '<script>x</script> invited you to Evil Bcc: x@example.com on Kora',
    );
  });

  it('escapes the user-controlled name', async () => {
    const element = templates['verify-email'].render(
      { name: '<script>x</script>', url: 'https://kora.test/v' },
      'en',
    );
    expect(await render(element)).not.toContain('<script>x</script>');
  });
});
