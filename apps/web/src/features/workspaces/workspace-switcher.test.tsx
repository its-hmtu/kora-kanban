import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, lastBody, renderAt, resetAuthTestState } from '../auth/test-helpers';
import { callsTo, serveWorkspaces, workspace } from './test-helpers';

beforeEach(resetAuthTestState);
afterEach(() => vi.unstubAllGlobals());

const sidebar = async () => within(await screen.findByTestId('sidebar'));

describe('workspace switcher', () => {
  it('lists my workspaces, marks the current one and links to each', async () => {
    serveWorkspaces([workspace('Acme'), workspace('Globex', 'MEMBER')]);
    renderAt('/w/globex');

    const globex = await (await sidebar()).findByRole('link', { name: 'Globex' });
    expect(globex).toHaveAttribute('aria-current', 'page');
    expect((await sidebar()).getByRole('link', { name: 'Acme' })).not.toHaveAttribute(
      'aria-current',
    );
    expect((await sidebar()).getByTestId('current-workspace')).toHaveTextContent('Globex');
  });

  it('navigates when another workspace is picked', async () => {
    serveWorkspaces([workspace('Acme'), workspace('Globex')]);
    const router = renderAt('/w/acme');

    fireEvent.click(await (await sidebar()).findByRole('link', { name: 'Globex' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/w/globex'));
  });

  it('creates a workspace from the dialog and opens it', async () => {
    const list = [workspace('Acme')];
    const { fetchMock } = serveWorkspaces(list, (path, init) => {
      if (path === '/workspaces' && init.method === 'POST') {
        const created = workspace('Globex Inc', 'OWNER', 'globex-inc');
        list.push(created);
        return { status: 201, body: { ...created, createdAt: 'x', memberCount: 1 } };
      }
      return undefined;
    });
    const router = renderAt('/w/acme');

    fireEvent.click(await (await sidebar()).findByRole('button', { name: 'Create workspace' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Workspace name'), {
      target: { value: '  Globex Inc ' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/w/globex-inc'));
    expect(lastBody(fetchMock)).toEqual({ name: 'Globex Inc' });
    expect(await (await sidebar()).findByRole('link', { name: 'Globex Inc' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes the create dialog with Cancel', async () => {
    serveWorkspaces([workspace('Acme')]);
    renderAt('/w/acme');
    fireEvent.click(await (await sidebar()).findByRole('button', { name: 'Create workspace' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('rejects an empty name without calling the API', async () => {
    const { fetchMock } = serveWorkspaces([workspace('Acme')]);
    renderAt('/w/acme');

    fireEvent.click(await (await sidebar()).findByRole('button', { name: 'Create workspace' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    expect(await within(dialog).findByText('Enter a name.')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/workspaces')).toHaveLength(0);
  });

  it('shows a server failure inside the dialog and keeps it open', async () => {
    serveWorkspaces([workspace('Acme')], (path, init) =>
      path === '/workspaces' && init.method === 'POST' ? apiError(500, 'INTERNAL') : undefined,
    );
    renderAt('/w/acme');

    fireEvent.click(await (await sidebar()).findByRole('button', { name: 'Create workspace' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Workspace name'), { target: { value: 'X' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Something went wrong. Please try again.',
    );
  });
});
