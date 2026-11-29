import type { BoardMemberDto, BoardSnapshot, WorkspaceMemberDto } from '@kora/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, renderAt, resetAuthTestState, type Reply } from '../auth/test-helpers';
import { ME, callsTo, serveWorkspaces, workspace } from '../workspaces/test-helpers';
import { queryClient } from '@/lib/query-client';
import { boardKey } from './api';
import { BID, mockBoardLayout, snapshot } from './test-helpers';

beforeEach(() => {
  resetAuthTestState();
  mockBoardLayout();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const wsMember = (
  userId: string,
  name: string,
  role: WorkspaceMemberDto['role'],
): WorkspaceMemberDto => ({
  userId,
  name,
  email: `${name.toLowerCase()}@example.com`,
  avatarUrl: null,
  role,
  joinedAt: '2026-01-01T00:00:00.000Z',
});
const boardMember = (
  userId: string,
  name: string,
  role: BoardMemberDto['role'],
  implicit = false,
): BoardMemberDto => ({ userId, name, avatarUrl: null, role, implicit });

const ME_ID = ME.user.id;
const WORKSPACE_MEMBERS = [
  wsMember(ME_ID, 'Ada', 'MEMBER'),
  wsMember('u-owner', 'Olga', 'OWNER'),
  wsMember('u-bob', 'Bob', 'MEMBER'),
  wsMember('u-cy', 'Cy', 'VIEWER'),
  wsMember('u-dee', 'Dee', 'MEMBER'),
];
const MEMBERS = [
  boardMember(ME_ID, 'Ada', 'ADMIN'),
  boardMember('u-owner', 'Olga', 'ADMIN', true),
  boardMember('u-bob', 'Bob', 'MEMBER'),
];

function serve(
  board: BoardSnapshot,
  handler: (path: string, init: RequestInit) => Reply | undefined = () => undefined,
) {
  return serveWorkspaces([workspace('Acme')], (path, init) => {
    const method = init.method ?? 'GET';
    const custom = handler(path, init);
    if (custom) return custom;
    if (path === `/boards/${BID}` && method === 'GET') return { status: 200, body: board };
    if (path === '/workspaces/id-acme/members' && method === 'GET') {
      return { status: 200, body: WORKSPACE_MEMBERS };
    }
    return undefined;
  }).fetchMock;
}

const sent = (f: ReturnType<typeof serve>, method: string, path: string) =>
  JSON.parse(String(callsTo(f, method, path)[0]![1]!.body)) as unknown;

const boardDto = (over: object = {}) => ({
  ...snapshot().board,
  boardVersion: '6',
  ...over,
});

async function openSettings() {
  fireEvent.click(await screen.findByRole('button', { name: 'Board settings' }));
  return screen.findByRole('dialog', { name: 'Board settings' });
}

describe('board header', () => {
  it('shows the name, visibility, and both buttons to an Admin', async () => {
    serve(snapshot({ members: MEMBERS }));
    renderAt(`/b/${BID}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Roadmap' })).toBeInTheDocument();
    expect(screen.getByText('Private')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Board settings' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Archived items' })).toBeInTheDocument();
  });

  it('shows a Member the archive but not the settings', async () => {
    serve(snapshot({ myRole: 'MEMBER' }));
    renderAt(`/b/${BID}`);
    await screen.findByTestId('card-k1');
    expect(screen.getByRole('button', { name: 'Archived items' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Board settings' })).toBeNull();
  });

  it('shows a Viewer the (read-only) archive but not the settings', async () => {
    serve(snapshot({ myRole: 'VIEWER' }));
    renderAt(`/b/${BID}`);
    await screen.findByTestId('card-k1');
    expect(screen.getByRole('button', { name: 'Archived items' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Board settings' })).toBeNull();
  });

  it('leaves an Admin of an archived board the archive and the settings, with Restore (no rename or archive)', async () => {
    serve(snapshot({ archived: true, members: MEMBERS }));
    renderAt(`/b/${BID}`);
    expect(await screen.findByRole('button', { name: 'Archived items' })).toBeInTheDocument();
    const dialog = await openSettings();
    expect(within(dialog).getByRole('button', { name: 'Restore board' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Archive board' })).toBeNull();
    expect(within(dialog).queryByLabelText('Board name')).toBeNull();
    expect(within(dialog).queryByRole('list', { name: 'Members' })).toBeNull();
  });
});

describe('board settings: general', () => {
  it('sends only the changed fields and shows the new name', async () => {
    const f = serve(snapshot({ members: MEMBERS }), (path, init) =>
      path === `/boards/${BID}` && init.method === 'PATCH'
        ? { status: 200, body: boardDto({ name: 'Plan', visibility: 'WORKSPACE' }) }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    fireEvent.change(within(dialog).getByLabelText('Board name'), { target: { value: ' Plan ' } });
    fireEvent.change(within(dialog).getByLabelText('Visibility'), {
      target: { value: 'WORKSPACE' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(callsTo(f, 'PATCH', `/boards/${BID}`)).toHaveLength(1));
    expect(sent(f, 'PATCH', `/boards/${BID}`)).toEqual({ name: 'Plan', visibility: 'WORKSPACE' });
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 1, name: 'Plan', hidden: true }),
      ).toBeInTheDocument(),
    );
    expect(document.querySelector('[data-slot="badge"]')).toHaveTextContent('Workspace');
  });

  it('sends only the name when only the name changed, and nothing when nothing changed', async () => {
    const f = serve(snapshot({ members: MEMBERS }), (path, init) =>
      path === `/boards/${BID}` && init.method === 'PATCH'
        ? { status: 200, body: boardDto({ name: 'Plan' }) }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(callsTo(f, 'PATCH', `/boards/${BID}`)).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText('Board name'), { target: { value: 'Plan' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(callsTo(f, 'PATCH', `/boards/${BID}`)).toHaveLength(1));
    expect(sent(f, 'PATCH', `/boards/${BID}`)).toEqual({ name: 'Plan' });
  });

  it('refuses an empty name without a request', async () => {
    const f = serve(snapshot({ members: MEMBERS }));
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    fireEvent.change(within(dialog).getByLabelText('Board name'), { target: { value: '  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Enter a board name.');
    expect(callsTo(f, 'PATCH', `/boards/${BID}`)).toHaveLength(0);
  });

  it('shows a failed save inline', async () => {
    serve(snapshot({ members: MEMBERS }), (path, init) =>
      path === `/boards/${BID}` && init.method === 'PATCH' ? apiError(500, 'INTERNAL') : undefined,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    fireEvent.change(within(dialog).getByLabelText('Board name'), { target: { value: 'Plan' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
  });
});

describe('board settings: members', () => {
  it('lists members; workspace admins are read-only, the caller has no controls on their own row', async () => {
    serve(snapshot({ members: MEMBERS }));
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    const list = within(dialog).getByRole('list', { name: 'Members' });
    const owner = within(list).getByTestId('board-member-u-owner');
    expect(owner).toHaveTextContent('Workspace admin');
    expect(within(owner).queryByRole('combobox')).toBeNull();
    expect(within(owner).queryByRole('button')).toBeNull();
    const me = within(list).getByTestId(`board-member-${ME_ID}`);
    expect(me).toHaveTextContent('(you)');
    expect(within(me).queryByRole('combobox')).toBeNull();
    const bob = within(list).getByTestId('board-member-u-bob');
    expect(within(bob).getByRole('combobox', { name: 'Role for Bob' })).toHaveValue('MEMBER');
  });

  it('changes a member’s role, limited by their workspace role', async () => {
    const f = serve(snapshot({ members: MEMBERS }), (path, init) =>
      path === `/boards/${BID}/members/u-bob` && init.method === 'PUT'
        ? { status: 200, body: { ...MEMBERS[2], role: 'VIEWER', boardVersion: '6' } }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    const select = await within(dialog).findByRole('combobox', { name: 'Role for Bob' });
    // Bob is a workspace Member: the ceiling is Admin (contracts/permissions.md "Role ceiling").
    await waitFor(() =>
      expect(Array.from((select as HTMLSelectElement).options).map((o) => o.value)).toEqual([
        'ADMIN',
        'MEMBER',
        'VIEWER',
      ]),
    );
    fireEvent.change(select, { target: { value: 'VIEWER' } });
    await waitFor(() => expect(callsTo(f, 'PUT', `/boards/${BID}/members/u-bob`)).toHaveLength(1));
    expect(sent(f, 'PUT', `/boards/${BID}/members/u-bob`)).toEqual({ role: 'VIEWER' });
  });

  it('removes a member', async () => {
    const f = serve(snapshot({ members: MEMBERS }), (path, init) =>
      path === `/boards/${BID}/members/u-bob` && init.method === 'DELETE'
        ? { status: 200, body: { boardVersion: '6' } }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Bob from the board' }));
    await waitFor(() =>
      expect(callsTo(f, 'DELETE', `/boards/${BID}/members/u-bob`)).toHaveLength(1),
    );
  });

  it('adds a workspace member who is not on the board, with roles up to their ceiling', async () => {
    const f = serve(snapshot({ members: MEMBERS }), (path, init) =>
      path === `/boards/${BID}/members/u-cy` && init.method === 'PUT'
        ? { status: 200, body: { ...boardMember('u-cy', 'Cy', 'VIEWER'), boardVersion: '6' } }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    const choose = await within(dialog).findByLabelText('Add a workspace member');
    // Only workspace members not already on the board are offered.
    await waitFor(() =>
      expect(Array.from((choose as HTMLSelectElement).options).map((o) => o.textContent)).toEqual([
        'Choose a member',
        'Cy',
        'Dee',
      ]),
    );
    expect(within(dialog).getByRole('button', { name: 'Add' })).toBeDisabled();
    fireEvent.change(choose, { target: { value: 'u-cy' } });
    // A workspace Viewer can only be a board Viewer.
    const role = within(dialog).getByLabelText('Role') as HTMLSelectElement;
    expect(Array.from(role.options).map((o) => o.value)).toEqual(['VIEWER']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(callsTo(f, 'PUT', `/boards/${BID}/members/u-cy`)).toHaveLength(1));
    expect(sent(f, 'PUT', `/boards/${BID}/members/u-cy`)).toEqual({ role: 'VIEWER' });
  });

  it('shows the API’s refusal of a role above the ceiling', async () => {
    serve(snapshot({ members: MEMBERS }), (path, init) =>
      path === `/boards/${BID}/members/u-dee` && init.method === 'PUT'
        ? apiError(422, 'VALIDATION', { fieldErrors: { role: ['ROLE_ABOVE_CEILING'] } })
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    const choose = await within(dialog).findByLabelText('Add a workspace member');
    await waitFor(() =>
      expect(within(dialog).getByRole('option', { name: 'Dee' })).toBeInTheDocument(),
    );
    fireEvent.change(choose, { target: { value: 'u-dee' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Their workspace role does not allow that board role.',
    );
  });
});

describe('board settings: archive and delete', () => {
  it('archives after a confirmation and shows the board as archived', async () => {
    const f = serve(snapshot({ members: MEMBERS }), (path, init) =>
      path === `/boards/${BID}/archive` && init.method === 'POST'
        ? { status: 200, body: boardDto({ archivedAt: '2026-02-01T00:00:00.000Z' }) }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Archive board' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Archive board Roadmap?' });
    expect(callsTo(f, 'POST', `/boards/${BID}/archive`)).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(callsTo(f, 'POST', `/boards/${BID}/archive`)).toHaveLength(1));
    expect(await screen.findByTestId('board-archived')).toBeInTheDocument();
    // The settings now offer Restore.
    expect(await screen.findByRole('button', { name: 'Restore board' })).toBeInTheDocument();
  });

  it('restores an archived board', async () => {
    const f = serve(snapshot({ archived: true, members: MEMBERS }), (path, init) =>
      path === `/boards/${BID}/restore` && init.method === 'POST'
        ? { status: 200, body: boardDto({ archivedAt: null }) }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore board' }));
    await waitFor(() => expect(callsTo(f, 'POST', `/boards/${BID}/restore`)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('board-archived')).toBeNull());
  });

  it('deletes only after the board name is typed, then leaves for the workspace without a not-found flash', async () => {
    let gone = false;
    const f = serve(snapshot({ members: MEMBERS }), (path, init) => {
      if (path === `/boards/${BID}` && init.method === 'DELETE') return { status: 204 };
      // Once the delete is under way the board is gone: a refetch would show the not-found view.
      if (path === `/boards/${BID}` && gone) return apiError(404, 'NOT_FOUND');
      return undefined;
    });
    // The delete takes a moment, and meanwhile something refetches the board (e.g. a realtime
    // event) while the page is still up.
    const inner = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/boards/${BID}`) && init?.method === 'DELETE') {
        gone = true;
        setTimeout(() => void queryClient.invalidateQueries({ queryKey: boardKey(BID) }), 10);
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return inner(url, init);
    });
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    const flashes: string[] = [];
    const watch = new MutationObserver(() => {
      if (document.querySelector('[data-testid="board-not-found"]')) flashes.push('not-found');
      if (document.body.textContent?.includes('Loading board...')) flashes.push('loading');
    });
    watch.observe(document.body, { subtree: true, childList: true });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete board' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete board Roadmap?' });
    const submit = within(confirm).getByRole('button', { name: 'Delete board' });
    expect(submit).toBeDisabled();
    fireEvent.change(within(confirm).getByLabelText('Type the board name to confirm'), {
      target: { value: 'Roadma' },
    });
    expect(submit).toBeDisabled();
    fireEvent.change(within(confirm).getByLabelText('Type the board name to confirm'), {
      target: { value: 'Roadmap' },
    });
    fireEvent.click(submit);
    await waitFor(() => expect(callsTo(f, 'DELETE', `/boards/${BID}`)).toHaveLength(1));
    expect(sent(f, 'DELETE', `/boards/${BID}`)).toEqual({ confirm: 'Roadmap' });
    expect(await screen.findByTestId('workspace-home')).toBeInTheDocument();
    watch.disconnect();
    expect(flashes).toEqual([]);
    expect(screen.queryByTestId('board-not-found')).toBeNull();
  });

  it('shows the API’s name mismatch', async () => {
    serve(snapshot({ members: MEMBERS }), (path, init) =>
      path === `/boards/${BID}` && init.method === 'DELETE'
        ? apiError(422, 'VALIDATION', { fieldErrors: { confirm: ['CONFIRM_MISMATCH'] } })
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openSettings();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete board' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete board Roadmap?' });
    fireEvent.change(within(confirm).getByLabelText('Type the board name to confirm'), {
      target: { value: 'Roadmap' },
    });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete board' }));
    expect(await within(confirm).findByRole('alert')).toHaveTextContent('The name does not match.');
  });
});
