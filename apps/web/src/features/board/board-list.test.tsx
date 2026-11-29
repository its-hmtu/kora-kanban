import type { BoardDto } from '@kora/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, lastBody, renderAt, resetAuthTestState } from '../auth/test-helpers';
import { callsTo, serveWorkspaces, workspace } from '../workspaces/test-helpers';

beforeEach(resetAuthTestState);
afterEach(() => vi.unstubAllGlobals());

const board = (id: string, name: string, over: Partial<BoardDto> = {}): BoardDto => ({
  id,
  workspaceId: 'id-acme',
  name,
  visibility: 'PRIVATE',
  mode: 'KANBAN',
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

const serve = (
  role: 'OWNER' | 'MEMBER' | 'VIEWER',
  boards: BoardDto[],
  handler: Parameters<typeof serveWorkspaces>[1] = () => undefined,
) =>
  serveWorkspaces([workspace('Acme', role)], (path, init) => {
    if (path === '/workspaces/id-acme/boards' && (init.method ?? 'GET') === 'GET') {
      return { status: 200, body: boards };
    }
    return handler(path, init);
  });

describe('board list', () => {
  it('lists boards as links to their page and keeps the Members/Settings links', async () => {
    serve('OWNER', [board('b1', 'Roadmap'), board('b2', 'Sprint', { visibility: 'WORKSPACE' })]);
    renderAt('/w/acme');
    const home = await screen.findByTestId('workspace-home');
    const link = await within(home).findByRole('link', { name: /Roadmap/ });
    expect(link).toHaveAttribute('href', '/b/b1');
    expect(within(home).getByRole('link', { name: /Sprint/ })).toHaveAttribute('href', '/b/b2');
    expect(within(home).getByText('Workspace')).toBeInTheDocument();
    expect(within(home).getByText('Private')).toBeInTheDocument();
    expect(within(home).getByRole('link', { name: 'Members' })).toBeInTheDocument();
    expect(within(home).getByRole('link', { name: 'Workspace settings' })).toBeInTheDocument();
  });

  it('shows an empty state', async () => {
    serve('OWNER', []);
    renderAt('/w/acme');
    expect(await screen.findByText('No boards yet')).toBeInTheDocument();
  });

  it('shows an error with no tile when the list fails to load', async () => {
    serveWorkspaces([workspace('Acme')], (path) =>
      path === '/workspaces/id-acme/boards' ? apiError(404, 'NOT_FOUND') : undefined,
    );
    renderAt('/w/acme');
    expect(await screen.findByRole('alert')).toHaveTextContent('Boards could not be loaded');
  });

  it('shows a loading state while the list loads', async () => {
    const { fetchMock } = serve('OWNER', []);
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      url.endsWith('/workspaces/id-acme/boards')
        ? new Promise<Response>(() => {})
        : fetchMock(url, init),
    );
    renderAt('/w/acme');
    const home = await screen.findByTestId('workspace-home');
    expect(within(home).getByText('Loading boards...')).toBeInTheDocument();
    expect(within(home).queryByText('No boards yet')).toBeNull();
  });

  it('lists archived boards on request, linking to their page', async () => {
    const { fetchMock } = serve('OWNER', [board('b1', 'Roadmap')], (path) =>
      path === '/workspaces/id-acme/boards?archived=true'
        ? {
            status: 200,
            body: [board('b7', 'Old plan', { archivedAt: '2026-02-01T00:00:00.000Z' })],
          }
        : undefined,
    );
    renderAt('/w/acme');
    const home = await screen.findByTestId('workspace-home');
    await within(home).findByRole('link', { name: /Roadmap/ });
    // Not loaded until asked for.
    expect(callsTo(fetchMock, 'GET', '/boards?archived=true')).toHaveLength(0);
    const toggle = within(home).getByRole('button', { name: 'Show archived boards' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    const archived = await within(home).findByRole('region', { name: 'Archived boards' });
    const link = await within(archived).findByRole('link', { name: /Old plan/ });
    expect(link).toHaveAttribute('href', '/b/b7');
    expect(within(home).getByRole('button', { name: 'Hide archived boards' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    fireEvent.click(within(home).getByRole('button', { name: 'Hide archived boards' }));
    expect(within(home).queryByRole('region', { name: 'Archived boards' })).toBeNull();
  });

  it('says so when there are no archived boards', async () => {
    serve('MEMBER', [board('b1', 'Roadmap')], (path) =>
      path === '/workspaces/id-acme/boards?archived=true' ? { status: 200, body: [] } : undefined,
    );
    renderAt('/w/acme');
    fireEvent.click(await screen.findByRole('button', { name: 'Show archived boards' }));
    expect(await screen.findByText('No archived boards.')).toBeInTheDocument();
  });

  it('shows an error when the archived list fails to load', async () => {
    serve('MEMBER', [board('b1', 'Roadmap')], (path) =>
      path === '/workspaces/id-acme/boards?archived=true'
        ? apiError(429, 'RATE_LIMITED')
        : undefined,
    );
    renderAt('/w/acme');
    fireEvent.click(await screen.findByRole('button', { name: 'Show archived boards' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Archived boards could not be loaded.',
    );
  });

  it('hides Create board from a Viewer', async () => {
    serve('VIEWER', [board('b1', 'Roadmap')]);
    renderAt('/w/acme');
    await screen.findByRole('link', { name: /Roadmap/ });
    expect(screen.queryByRole('button', { name: 'Create board' })).not.toBeInTheDocument();
  });
});

describe('create board dialog', () => {
  const open = async () => {
    renderAt('/w/acme');
    const home = await screen.findByTestId('workspace-home');
    fireEvent.click(await within(home).findByRole('button', { name: 'Create board' }));
    return screen.findByRole('dialog');
  };

  it('creates with the defaults (Private, default template) and opens the board', async () => {
    const { fetchMock } = serve('MEMBER', [], (path, init) =>
      path === '/workspaces/id-acme/boards' && init.method === 'POST'
        ? { status: 201, body: { ...board('b9', 'Launch'), boardVersion: '1' } }
        : undefined,
    );
    const dialog = await open();
    fireEvent.change(within(dialog).getByLabelText('Board name'), { target: { value: 'Launch' } });
    expect(within(dialog).getByLabelText('Visibility')).toHaveValue('PRIVATE');
    expect(within(dialog).getByLabelText('Template')).toHaveValue('default');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(callsTo(fetchMock, 'POST', '/workspaces/id-acme/boards')).toHaveLength(1),
    );
    expect(lastBody(fetchMock)).toEqual({
      name: 'Launch',
      visibility: 'PRIVATE',
      template: 'default',
    });
    const [, init] = callsTo(fetchMock, 'POST', '/workspaces/id-acme/boards')[0]!;
    expect((init!.headers as Headers).get('X-Client-Mutation-Id')).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('sends the chosen visibility and blank template', async () => {
    const { fetchMock } = serve('OWNER', [], (path, init) =>
      path === '/workspaces/id-acme/boards' && init.method === 'POST'
        ? { status: 201, body: { ...board('b9', 'X'), boardVersion: '1' } }
        : undefined,
    );
    const dialog = await open();
    fireEvent.change(within(dialog).getByLabelText('Board name'), { target: { value: 'X' } });
    fireEvent.change(within(dialog).getByLabelText('Visibility'), {
      target: { value: 'WORKSPACE' },
    });
    fireEvent.change(within(dialog).getByLabelText('Template'), { target: { value: 'blank' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(lastBody(fetchMock)).toEqual({
        name: 'X',
        visibility: 'WORKSPACE',
        template: 'blank',
      }),
    );
  });

  it('refuses an empty name without calling the API', async () => {
    const { fetchMock } = serve('MEMBER', []);
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    expect(await within(dialog).findByText('Enter a name.')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/workspaces/id-acme/boards')).toHaveLength(0);
  });

  it('shows a failure inline and keeps the dialog open', async () => {
    serve('MEMBER', [], (path, init) =>
      path === '/workspaces/id-acme/boards' && init.method === 'POST'
        ? apiError(500, 'INTERNAL')
        : undefined,
    );
    const dialog = await open();
    fireEvent.change(within(dialog).getByLabelText('Board name'), { target: { value: 'Launch' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Something went wrong');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
