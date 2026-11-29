import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, lastBody, renderAt, resetAuthTestState, stubApi } from '../auth/test-helpers';
import type { Reply } from '../auth/test-helpers';
import { callsTo, ME, workspace } from './test-helpers';

beforeEach(resetAuthTestState);
afterEach(() => vi.unstubAllGlobals());

const PREVIEW = {
  workspace: { name: 'Acme' },
  inviter: { name: 'Olga' },
  role: 'MEMBER',
  kind: 'email',
};

function serve(opts: { signedIn: boolean; preview?: Reply; accept?: Reply; verified?: boolean }) {
  return stubApi((path, init) => {
    const method = init.method ?? 'GET';
    if (path === '/invitations/T' && method === 'GET') {
      return opts.preview ?? { status: 200, body: PREVIEW };
    }
    if (path === '/invitations/T/accept') {
      return (
        opts.accept ?? {
          status: 200,
          body: { workspace: workspace('Acme', 'MEMBER'), alreadyMember: false, role: 'MEMBER' },
        }
      );
    }
    if (path === '/me') {
      if (!opts.signedIn) return apiError(401, 'UNAUTHENTICATED');
      return {
        status: 200,
        body: {
          ...ME,
          user: { ...ME.user, emailVerifiedAt: opts.verified === false ? null : 'x' },
          workspaces: [workspace('Acme', 'MEMBER')],
        },
      };
    }
    return undefined;
  });
}

describe('invite page', () => {
  it('shows the preview and a join button when signed in', async () => {
    serve({ signedIn: true });
    renderAt('/invite/T');
    await screen.findByTestId('invite-page');
    expect(screen.getByText('Olga invited you to join Acme.')).toBeInTheDocument();
    expect(screen.getByText('Role: Member')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Join Acme' })).toBeInTheDocument();
  });

  it('sends a signed-out visitor to login or register with next', async () => {
    serve({ signedIn: false });
    renderAt('/invite/T');
    expect(await screen.findByRole('link', { name: 'Sign in' })).toHaveAttribute(
      'href',
      '/login?next=%2Finvite%2FT',
    );
    expect(screen.getByRole('link', { name: 'Create account' })).toHaveAttribute(
      'href',
      '/register?next=%2Finvite%2FT',
    );
    expect(screen.queryByRole('button', { name: 'Join Acme' })).not.toBeInTheDocument();
  });

  it('accepts and opens the workspace', async () => {
    const fetchMock = serve({ signedIn: true });
    const router = renderAt('/invite/T');
    fireEvent.click(await screen.findByRole('button', { name: 'Join Acme' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/w/acme'));
    expect(callsTo(fetchMock, 'POST', '/invitations/T/accept')).toHaveLength(1);
  });

  it('asks to verify the email first and can resend the link', async () => {
    const fetchMock = serve({
      signedIn: true,
      verified: false,
      accept: apiError(403, 'FORBIDDEN', { reason: 'EMAIL_NOT_VERIFIED' }),
    });
    renderAt('/invite/T');
    fireEvent.click(await screen.findByRole('button', { name: 'Join Acme' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Verify your email first');
    fireEvent.click(screen.getByRole('button', { name: 'Resend verification email' }));
    await waitFor(() =>
      expect(callsTo(fetchMock, 'POST', '/auth/verify-email/resend')).toHaveLength(1),
    );
    expect(await screen.findByText('Verification email sent.')).toBeInTheDocument();
    // The emailed link brings the user back to this invite once verified.
    expect(lastBody(fetchMock)).toEqual({ next: '/invite/T' });
  });

  it('tells an existing member they keep their role, and opens the workspace on request', async () => {
    serve({
      signedIn: true,
      accept: {
        status: 200,
        body: { workspace: workspace('Acme', 'VIEWER'), alreadyMember: true, role: 'VIEWER' },
      },
    });
    const router = renderAt('/invite/T');
    fireEvent.click(await screen.findByRole('button', { name: 'Join Acme' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      "You're already a member of Acme as Viewer.",
    );
    expect(router.state.location.pathname).toBe('/invite/T');
    expect(screen.queryByRole('button', { name: 'Join Acme' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Go to workspace' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/w/acme'));
  });

  it('explains an email mismatch and offers to switch account', async () => {
    const fetchMock = serve({
      signedIn: true,
      accept: apiError(403, 'FORBIDDEN', { reason: 'EMAIL_MISMATCH' }),
    });
    const router = renderAt('/invite/T');
    fireEvent.click(await screen.findByRole('button', { name: 'Join Acme' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This invite is for a different email address.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Switch account' }));
    await waitFor(() => expect(callsTo(fetchMock, 'POST', '/auth/logout')).toHaveLength(1));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(router.state.location.search).toEqual({ next: '/invite/T' });
  });

  it('offers a retry instead of "invalid" when the preview fails for another reason', async () => {
    let fail = true;
    stubApi((path) => {
      if (path === '/invitations/T') {
        return fail ? apiError(500, 'INTERNAL') : { status: 200, body: PREVIEW };
      }
      if (path === '/me') return apiError(401, 'UNAUTHENTICATED');
      return undefined;
    });
    renderAt('/invite/T');
    expect(await screen.findByRole('alert', {}, { timeout: 5000 })).toHaveTextContent(
      'Something went wrong. Please try again.',
    );
    expect(screen.queryByTestId('invite-invalid')).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('invite-page')).toBeInTheDocument();
  }, 10_000);

  it('shows an invalid-or-expired view for an unknown token', async () => {
    serve({ signedIn: true, preview: apiError(404, 'NOT_FOUND') });
    renderAt('/invite/T');
    expect(await screen.findByTestId('invite-invalid')).toHaveTextContent(
      'This invite is invalid or has expired.',
    );
    expect(screen.queryByRole('button', { name: /Join/ })).not.toBeInTheDocument();
  });
});
