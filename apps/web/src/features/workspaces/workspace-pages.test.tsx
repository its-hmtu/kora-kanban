import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, lastBody, renderAt, resetAuthTestState } from '../auth/test-helpers';
import { callsTo, ME, serveWorkspaces, workspace } from './test-helpers';

beforeEach(resetAuthTestState);
afterEach(() => vi.unstubAllGlobals());

describe('app index', () => {
  it('redirects to the first workspace', async () => {
    serveWorkspaces([workspace('Acme'), workspace('Globex')]);
    const router = renderAt('/');
    expect(await screen.findByTestId('workspace-home')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/w/acme');
  });

  it('shows an empty state with a create button when I have no workspaces', async () => {
    serveWorkspaces([]);
    const router = renderAt('/');
    const page = await screen.findByTestId('index-page');
    expect(page).toHaveTextContent('You have no workspaces yet');
    fireEvent.click(within(page).getByRole('button', { name: 'Create workspace' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/');
  });
});

describe('workspace home', () => {
  it('shows the name and an empty state when there are no boards', async () => {
    serveWorkspaces([workspace('Acme')], (path) =>
      path === '/workspaces/id-acme/boards' ? { status: 200, body: [] } : undefined,
    );
    renderAt('/w/acme');
    const home = await screen.findByTestId('workspace-home');
    expect(within(home).getByRole('heading', { name: 'Acme' })).toBeInTheDocument();
    expect(await within(home).findByText('No boards yet')).toBeInTheDocument();
  });

  it.each(['OWNER', 'VIEWER'] as const)(
    'links every member (%s) to Members and Settings',
    async (role) => {
      serveWorkspaces([workspace('Acme', role)]);
      renderAt('/w/acme');
      const home = await screen.findByTestId('workspace-home');
      expect(within(home).getByRole('link', { name: 'Members' })).toHaveAttribute(
        'href',
        '/w/acme/settings/members',
      );
      expect(within(home).getByRole('link', { name: 'Workspace settings' })).toHaveAttribute(
        'href',
        '/w/acme/settings',
      );
    },
  );

  it('lets a Viewer reach the members page from home and leave', async () => {
    const { fetchMock } = serveWorkspaces([workspace('Acme', 'VIEWER')], (path, init) => {
      if (path === '/workspaces/id-acme/members' && (init.method ?? 'GET') === 'GET') {
        return {
          status: 200,
          body: [
            {
              userId: ME.user.id,
              name: 'Ada',
              email: 'ada@example.com',
              avatarUrl: null,
              role: 'VIEWER',
              joinedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        };
      }
      if (path === `/workspaces/id-acme/members/${ME.user.id}` && init.method === 'DELETE') {
        return { status: 204 };
      }
      return undefined;
    });
    const router = renderAt('/w/acme');
    fireEvent.click(await screen.findByRole('link', { name: 'Members' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/w/acme/settings/members'));
    fireEvent.click(await screen.findByRole('button', { name: 'Leave workspace' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
    await waitFor(() =>
      expect(callsTo(fetchMock, 'DELETE', `/members/${ME.user.id}`)).toHaveLength(1),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });

  it('shows a not-found view for an unknown slug', async () => {
    serveWorkspaces([workspace('Acme')]);
    renderAt('/w/nope');
    expect(await screen.findByTestId('workspace-not-found')).toHaveTextContent(
      'Workspace not found',
    );
    expect(screen.queryByTestId('workspace-home')).not.toBeInTheDocument();
  });
});

describe('general settings', () => {
  it('lets an Owner rename and refreshes the name everywhere', async () => {
    const list = [workspace('Acme')];
    const { fetchMock } = serveWorkspaces(list, (path, init) => {
      if (path === '/workspaces/id-acme' && init.method === 'PATCH') {
        list[0] = { ...list[0]!, name: 'Acme Corp' };
        return { status: 200, body: { ...list[0], createdAt: 'x', memberCount: 1 } };
      }
      return undefined;
    });
    renderAt('/w/acme/settings');

    const input = await screen.findByLabelText('Workspace name');
    expect(input).toHaveValue('Acme');
    fireEvent.change(input, { target: { value: ' Acme Corp ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(lastBody(fetchMock)).toEqual({ name: 'Acme Corp' }));
    expect(
      await within(screen.getByTestId('sidebar')).findByRole('link', { name: 'Acme Corp' }),
    ).toBeInTheDocument();
  });

  it('rejects an empty name without calling the API', async () => {
    const { fetchMock } = serveWorkspaces([workspace('Acme')]);
    renderAt('/w/acme/settings');
    fireEvent.change(await screen.findByLabelText('Workspace name'), { target: { value: ' ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Enter a name.')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'PATCH', '/workspaces/id-acme')).toHaveLength(0);
  });

  it('lets an Admin rename but not delete', async () => {
    serveWorkspaces([workspace('Acme', 'ADMIN')]);
    renderAt('/w/acme/settings');
    expect(await screen.findByLabelText('Workspace name')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete workspace' })).not.toBeInTheDocument();
  });

  it.each(['MEMBER', 'VIEWER'] as const)('makes the page read-only for a %s', async (role) => {
    serveWorkspaces([workspace('Acme', role)]);
    renderAt('/w/acme/settings');
    expect(await screen.findByLabelText('Workspace name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete workspace' })).not.toBeInTheDocument();
    expect(
      screen.getByText('Only an Owner or Admin can rename this workspace.'),
    ).toBeInTheDocument();
  });

  it('deletes only after the name is typed, then goes to the app index', async () => {
    const list = [workspace('Acme'), workspace('Globex')];
    const { fetchMock } = serveWorkspaces(list, (path, init) => {
      if (path === '/workspaces/id-acme' && init.method === 'DELETE') {
        list.splice(0, 1);
        return { status: 204 };
      }
      return undefined;
    });
    const router = renderAt('/w/acme/settings');

    fireEvent.click(await screen.findByRole('button', { name: 'Delete workspace' }));
    const dialog = await screen.findByRole('alertdialog');
    const confirm = within(dialog).getByRole('button', { name: 'Delete permanently' });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Type the workspace name to confirm'), {
      target: { value: 'Acme' },
    });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);

    await waitFor(() => expect(lastBody(fetchMock)).toEqual({ confirm: 'Acme' }));
    // `/` then redirects to the remaining workspace.
    await waitFor(() => expect(router.state.location.pathname).toBe('/w/globex'));
  });

  it('never renders the not-found view while deleting the current workspace', async () => {
    const list = [workspace('Acme'), workspace('Globex')];
    serveWorkspaces(list, (path, init) => {
      if (path === '/workspaces/id-acme' && init.method === 'DELETE') {
        list.splice(0, 1);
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
    const router = renderAt('/w/acme/settings');
    // Hold the navigation back so the cache update gets a chance to re-render the old page.
    const navigate = router.navigate.bind(router);
    router.navigate = (async (options: Parameters<typeof navigate>[0]) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return navigate(options);
    }) as typeof router.navigate;

    fireEvent.click(await screen.findByRole('button', { name: 'Delete workspace' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.change(within(dialog).getByLabelText('Type the workspace name to confirm'), {
      target: { value: 'Acme' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/w/globex'));
    await screen.findByTestId('workspace-home');
    observer.disconnect();
    expect(sawNotFound).toBe(false);
  });

  it('shows a server confirm mismatch inside the dialog', async () => {
    serveWorkspaces([workspace('Acme')], (path, init) =>
      path === '/workspaces/id-acme' && init.method === 'DELETE'
        ? apiError(422, 'VALIDATION', { fieldErrors: { confirm: ['CONFIRM_MISMATCH'] } })
        : undefined,
    );
    const router = renderAt('/w/acme/settings');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete workspace' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.change(within(dialog).getByLabelText('Type the workspace name to confirm'), {
      target: { value: 'Acme' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The name does not match.');
    expect(router.state.location.pathname).toBe('/w/acme/settings');
  });
});
