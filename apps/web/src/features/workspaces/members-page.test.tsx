import type { InvitationDto, WorkspaceMemberDto, WorkspaceRole } from '@kora/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, lastBody, renderAt, resetAuthTestState } from '../auth/test-helpers';
import type { Reply } from '../auth/test-helpers';
import { callsTo, ME, serveWorkspaces, workspace } from './test-helpers';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() }, Toaster: () => null }));

beforeEach(resetAuthTestState);
afterEach(() => vi.unstubAllGlobals());

const member = (userId: string, name: string, role: WorkspaceRole): WorkspaceMemberDto => ({
  userId,
  name,
  email: `${name.toLowerCase()}@example.com`,
  avatarUrl: null,
  role,
  joinedAt: '2026-01-01T00:00:00.000Z',
});
const SELF = ME.user.id;
const invite = (id: string, email: string | null, role: WorkspaceRole): InvitationDto => ({
  id,
  email,
  role,
  status: 'PENDING',
  expiresAt: '2026-12-01T00:00:00.000Z',
  invitedBy: { id: SELF, name: 'Ada' },
});

function setup(
  role: WorkspaceRole,
  extra?: (path: string, init: RequestInit) => Reply | undefined,
  invitations: InvitationDto[] = [],
) {
  const members = [
    member(SELF, 'Ada', role),
    member('u-owner', 'Olga', 'OWNER'),
    member('u-admin', 'Adam', 'ADMIN'),
    member('u-member', 'Mia', 'MEMBER'),
  ];
  const served = serveWorkspaces([workspace('Acme', role)], (path, init) => {
    const custom = extra?.(path, init);
    if (custom) return custom;
    if (path === '/workspaces/id-acme/members' && (init.method ?? 'GET') === 'GET') {
      return { status: 200, body: members };
    }
    if (path === '/workspaces/id-acme/invitations' && (init.method ?? 'GET') === 'GET') {
      return { status: 200, body: invitations };
    }
    return undefined;
  });
  const router = renderAt('/w/acme/settings/members');
  return { ...served, router };
}

const row = async (userId: string) => within(await screen.findByTestId(`member-${userId}`));

describe('members page: permission matrix', () => {
  it('Owner can change anyone but themselves, remove others and leave', async () => {
    setup('OWNER');
    const olga = await row('u-owner');
    expect(olga.getByLabelText('Role for Olga')).toBeEnabled();
    expect(olga.getByRole('button', { name: 'Remove Olga' })).toBeInTheDocument();
    const owners = within(screen.getByLabelText('Role for Mia')).getAllByRole('option');
    expect(owners.map((o) => o.textContent)).toEqual(['Owner', 'Admin', 'Member', 'Viewer']);
    const self = await row(SELF);
    expect(self.queryByLabelText('Role for Ada')).not.toBeInTheDocument();
    expect(self.queryByRole('button', { name: 'Remove Ada' })).not.toBeInTheDocument();
    expect(self.getByRole('button', { name: 'Leave workspace' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Invite people' })).toBeInTheDocument();
  });

  it('Admin cannot touch an Owner and cannot grant Owner', async () => {
    setup('ADMIN');
    const olga = await row('u-owner');
    expect(olga.queryByLabelText('Role for Olga')).not.toBeInTheDocument();
    expect(olga.queryByRole('button', { name: 'Remove Olga' })).not.toBeInTheDocument();
    expect(olga.getByText('Owner')).toBeInTheDocument();
    const mia = await row('u-member');
    const options = within(screen.getByLabelText('Role for Mia')).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['Admin', 'Member', 'Viewer']);
    expect(mia.getByRole('button', { name: 'Remove Mia' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Invite people' })).toBeInTheDocument();
  });

  it.each(['MEMBER', 'VIEWER'] as const)(
    '%s sees a read-only table and can leave',
    async (role) => {
      const { fetchMock } = setup(role);
      await row('u-member');
      expect(screen.queryByLabelText(/Role for/)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Invite people' })).not.toBeInTheDocument();
      expect(screen.queryByTestId('pending-invites')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Leave workspace' })).toBeInTheDocument();
      expect(callsTo(fetchMock, 'GET', '/invitations')).toHaveLength(0);
    },
  );
});

describe('members page: loading and errors', () => {
  it('shows a loading state, then the members', async () => {
    setup('VIEWER');
    expect(await screen.findByText('Loading members...')).toBeInTheDocument();
    await row('u-member');
    expect(screen.queryByText('Loading members...')).not.toBeInTheDocument();
  });

  it('shows an error (not an empty table) when the list fails, e.g. after being removed', async () => {
    let fail = true;
    const { fetchMock } = setup('MEMBER', (path, init) =>
      fail && path === '/workspaces/id-acme/members' && (init.method ?? 'GET') === 'GET'
        ? apiError(404, 'NOT_FOUND')
        : undefined,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the members.');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await row('u-member');
    expect(callsTo(fetchMock, 'GET', '/members')).toHaveLength(2);
  });
});

describe('members page: actions', () => {
  it('changes a role', async () => {
    const { fetchMock } = setup('ADMIN', (path, init) =>
      path === '/workspaces/id-acme/members/u-member' && init.method === 'PATCH'
        ? { status: 200, body: member('u-member', 'Mia', 'VIEWER') }
        : undefined,
    );
    await row('u-member');
    fireEvent.change(screen.getByLabelText('Role for Mia'), { target: { value: 'VIEWER' } });
    await waitFor(() => expect(lastBody(fetchMock)).toEqual({ role: 'VIEWER' }));
  });

  it('shows LAST_OWNER inline when a role change is refused', async () => {
    setup('OWNER', (path, init) =>
      init.method === 'PATCH' ? apiError(409, 'LAST_OWNER') : undefined,
    );
    await row('u-owner');
    fireEvent.change(screen.getByLabelText('Role for Olga'), { target: { value: 'MEMBER' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A workspace must keep at least one Owner.',
    );
  });

  it('removes a member after confirming', async () => {
    const { fetchMock } = setup('OWNER');
    const mia = await row('u-member');
    fireEvent.click(mia.getByRole('button', { name: 'Remove Mia' }));
    expect(callsTo(fetchMock, 'DELETE', '/members/u-member')).toHaveLength(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove member' }));
    await waitFor(() => expect(callsTo(fetchMock, 'DELETE', '/members/u-member')).toHaveLength(1));
  });

  it('leaves the workspace and goes home', async () => {
    const { fetchMock, router, workspaces } = setup('MEMBER', (path, init) => {
      if (path === `/workspaces/id-acme/members/${SELF}` && init.method === 'DELETE') {
        return { status: 204 };
      }
      return undefined;
    });
    fireEvent.click((await row(SELF)).getByRole('button', { name: 'Leave workspace' }));
    workspaces.length = 0; // the refreshed profile no longer lists it
    fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(callsTo(fetchMock, 'DELETE', `/members/${SELF}`)).toHaveLength(1));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });

  it('never renders the not-found view while leaving the current workspace', async () => {
    const { router, workspaces } = setup('MEMBER', (path, init) => {
      if (path === `/workspaces/id-acme/members/${SELF}` && init.method === 'DELETE') {
        workspaces.length = 0;
        return { status: 204 };
      }
      return undefined;
    });
    let sawNotFound = false;
    const observer = new MutationObserver((records) => {
      for (const node of records.flatMap((r) => [...r.addedNodes])) {
        const el = node as Element;
        if (el.matches?.('[data-testid="workspace-not-found"]')) sawNotFound = true;
        if (el.querySelector?.('[data-testid="workspace-not-found"]')) sawNotFound = true;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const navigate = router.navigate.bind(router);
    router.navigate = (async (options: Parameters<typeof navigate>[0]) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return navigate(options);
    }) as typeof router.navigate;
    fireEvent.click((await row(SELF)).getByRole('button', { name: 'Leave workspace' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    await screen.findByTestId('index-page');
    observer.disconnect();
    expect(sawNotFound).toBe(false);
  });

  it('shows LAST_OWNER when the last Owner tries to leave', async () => {
    setup('OWNER', (path, init) =>
      init.method === 'DELETE' ? apiError(409, 'LAST_OWNER') : undefined,
    );
    fireEvent.click((await row(SELF)).getByRole('button', { name: 'Leave workspace' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A workspace must keep at least one Owner.',
    );
  });
});

describe('members page: invitations', () => {
  const created = {
    invitation: invite('i9', 'new@example.com', 'MEMBER'),
    url: 'http://x/invite/T',
  };

  it('invites by email with a role', async () => {
    const { fetchMock } = setup('OWNER', (path, init) =>
      path === '/workspaces/id-acme/invitations' && init.method === 'POST'
        ? { status: 201, body: created }
        : undefined,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Invite people' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Email'), {
      target: { value: 'new@example.com' },
    });
    fireEvent.change(within(dialog).getByLabelText('Role'), { target: { value: 'VIEWER' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    await waitFor(() =>
      expect(lastBody(fetchMock)).toEqual({ email: 'new@example.com', role: 'VIEWER' }),
    );
    expect(toast.success).toHaveBeenCalledWith('Invitation sent to new@example.com.');
  });

  it('rejects an invalid email without calling the API', async () => {
    const { fetchMock } = setup('OWNER');
    fireEvent.click(await screen.findByRole('button', { name: 'Invite people' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Email'), { target: { value: 'nope' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    expect(await within(dialog).findByText('Enter a valid email address.')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/invitations')).toHaveLength(0);
  });

  it('shows a 409 conflict inline', async () => {
    setup('OWNER', (path, init) =>
      init.method === 'POST' ? apiError(409, 'CONFLICT') : undefined,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Invite people' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Email'), {
      target: { value: 'new@example.com' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'This person is already a member.',
    );
  });

  it('asks an unverified inviter to verify before sending email invites, with a resend', async () => {
    const { fetchMock } = setup('OWNER', (path, init) =>
      path === '/workspaces/id-acme/invitations' && init.method === 'POST'
        ? apiError(403, 'FORBIDDEN', { reason: 'EMAIL_NOT_VERIFIED' })
        : undefined,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Invite people' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Email'), {
      target: { value: 'new@example.com' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Verify your email to send email invites.',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Resend verification email' }));
    await waitFor(() =>
      expect(callsTo(fetchMock, 'POST', '/auth/verify-email/resend')).toHaveLength(1),
    );
    expect(await within(dialog).findByText('Verification email sent.')).toBeInTheDocument();
  });

  it('shows the email invite rate limit inline', async () => {
    setup('OWNER', (path, init) =>
      path === '/workspaces/id-acme/invitations' && init.method === 'POST'
        ? apiError(429, 'RATE_LIMITED')
        : undefined,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Invite people' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Email'), {
      target: { value: 'new@example.com' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'You have sent too many email invites. Try again later, or share an invite link.',
    );
  });

  it('closes the invite dialog with Cancel', async () => {
    setup('OWNER');
    fireEvent.click(await screen.findByRole('button', { name: 'Invite people' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('copies a link invite to the clipboard', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const { fetchMock } = setup('ADMIN', (path, init) =>
      path === '/workspaces/id-acme/invitations' && init.method === 'POST'
        ? {
            status: 201,
            body: { invitation: invite('i8', null, 'MEMBER'), url: 'http://x/invite/T' },
          }
        : undefined,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Invite people' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Invite link' }));
    expect(within(dialog).queryByLabelText('Email')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy invite link' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('http://x/invite/T'));
    expect(lastBody(fetchMock)).toEqual({ role: 'MEMBER' });
    expect(toast.success).toHaveBeenCalledWith('Invite link copied.');
  });

  it('lists pending invites and revokes one', async () => {
    const { fetchMock } = setup('OWNER', undefined, [
      invite('i1', 'a@example.com', 'MEMBER'),
      invite('i2', null, 'VIEWER'),
    ]);
    const pending = await screen.findByTestId('pending-invites');
    expect(await within(pending).findByText('a@example.com')).toBeInTheDocument();
    expect(within(pending).getByText('Link')).toBeInTheDocument();
    fireEvent.click(
      within(pending).getByRole('button', { name: 'Revoke invite for a@example.com' }),
    );
    await waitFor(() => expect(callsTo(fetchMock, 'DELETE', '/invitations/i1')).toHaveLength(1));
  });
});
