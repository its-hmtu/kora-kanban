import type {
  ArchivedCardDto,
  ArchivedColumnDto,
  BoardArchiveItems,
  BoardSnapshot,
} from '@kora/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, renderAt, resetAuthTestState, type Reply } from '../auth/test-helpers';
import { callsTo, serveWorkspaces, workspace } from '../workspaces/test-helpers';
import { BID, card, mockBoardLayout, snapshot } from './test-helpers';

beforeEach(() => {
  resetAuthTestState();
  mockBoardLayout();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const archivedColumn = (id: string, name: string): ArchivedColumnDto => ({
  id,
  name,
  position: 'a5',
  category: 'TODO',
  archivedAt: '2026-02-01T00:00:00.000Z',
});
const archivedCard = (id: string, columnId: string, title: string): ArchivedCardDto => ({
  ...card(id, columnId, 'a9', { title, number: 7 }),
  archivedAt: '2026-02-02T00:00:00.000Z',
});

const ITEMS: BoardArchiveItems = {
  columns: [archivedColumn('c9', 'Old column')],
  cards: [archivedCard('k8', 'c1', 'Lone card'), archivedCard('k9', 'c9', 'Column card')],
};

function serve(
  board: BoardSnapshot,
  items: BoardArchiveItems | Reply = ITEMS,
  handler: (path: string, init: RequestInit) => Reply | undefined = () => undefined,
) {
  return serveWorkspaces([workspace('Acme')], (path, init) => {
    const custom = handler(path, init);
    if (custom) return custom;
    const method = init.method ?? 'GET';
    if (path === `/boards/${BID}` && method === 'GET') return { status: 200, body: board };
    if (path === `/boards/${BID}/archive-items` && method === 'GET') {
      return 'status' in items ? items : { status: 200, body: items };
    }
    return undefined;
  }).fetchMock;
}

async function openArchive() {
  fireEvent.click(await screen.findByRole('button', { name: 'Archived items' }));
  return screen.findByRole('dialog', { name: 'Archived items' });
}

describe('archive sheet', () => {
  it('lists archived columns and cards', async () => {
    serve(snapshot());
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    const column = await within(sheet).findByTestId('archived-column-c9');
    expect(column).toHaveTextContent('Old column');
    expect(within(sheet).getByTestId('archived-card-k8')).toHaveTextContent('Lone card');
    expect(within(sheet).getByTestId('archived-card-k8')).toHaveTextContent('#7');
  });

  it('shows a load error with a retry', async () => {
    const f = serve(snapshot(), apiError(404, 'NOT_FOUND'));
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    expect(await within(sheet).findByRole('alert')).toHaveTextContent('could not be loaded');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(callsTo(f, 'GET', `/boards/${BID}/archive-items`).length).toBeGreaterThan(1),
    );
  });

  it('says so when nothing is archived', async () => {
    serve(snapshot(), { columns: [], cards: [] });
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    expect(await within(sheet).findByText('Nothing is archived.')).toBeInTheDocument();
  });

  it('restores a column and refreshes the board and the list', async () => {
    let restored = false;
    const f = serve(snapshot(), ITEMS, (path, init) => {
      if (path === '/columns/c9/restore' && init.method === 'POST') {
        restored = true;
        return {
          status: 200,
          body: {
            id: 'c9',
            name: 'Old column',
            position: 'a5',
            category: 'TODO',
            archivedAt: null,
            boardVersion: '6',
          },
        };
      }
      if (restored && path === `/boards/${BID}/archive-items`) {
        return { status: 200, body: { columns: [], cards: [ITEMS.cards[0]] } };
      }
      return undefined;
    });
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    fireEvent.click(
      await within(sheet).findByRole('button', { name: 'Restore column Old column' }),
    );
    await waitFor(() => expect(callsTo(f, 'POST', '/columns/c9/restore')).toHaveLength(1));
    await waitFor(() => expect(within(sheet).queryByTestId('archived-column-c9')).toBeNull());
    await waitFor(() => expect(callsTo(f, 'GET', `/boards/${BID}`).length).toBeGreaterThan(1));
  });

  it('restores a card, but not one whose column is archived', async () => {
    const f = serve(snapshot(), ITEMS, (path, init) =>
      path === '/cards/k8/restore' && init.method === 'POST'
        ? { status: 200, body: { ...card('k8', 'c1', 'a9'), boardVersion: '6' } }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    const inColumn = await within(sheet).findByTestId('archived-card-k9');
    expect(within(inColumn).queryByRole('button', { name: /^Restore card/ })).toBeNull();
    expect(inColumn).toHaveTextContent('Restore its column to bring it back.');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Restore card Lone card' }));
    await waitFor(() => expect(callsTo(f, 'POST', '/cards/k8/restore')).toHaveLength(1));
  });

  it('shows a refused restore inline', async () => {
    serve(snapshot(), ITEMS, (path, init) =>
      path === '/cards/k8/restore' && init.method === 'POST'
        ? apiError(409, 'CONFLICT')
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Restore card Lone card' }));
    expect(await within(sheet).findByRole('alert')).toBeInTheDocument();
  });

  it('deletes a card permanently only after a confirmation (Admin)', async () => {
    const f = serve(snapshot(), ITEMS, (path, init) =>
      path === '/cards/k8' && init.method === 'DELETE'
        ? { status: 200, body: { boardVersion: '6' } }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    fireEvent.click(
      await within(sheet).findByRole('button', { name: 'Delete card Lone card permanently' }),
    );
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Delete card Lone card permanently?',
    });
    expect(callsTo(f, 'DELETE', '/cards/k8')).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete permanently' }));
    await waitFor(() => expect(callsTo(f, 'DELETE', '/cards/k8')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('cancelling the confirmation deletes nothing', async () => {
    const f = serve(snapshot());
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    fireEvent.click(
      await within(sheet).findByRole('button', { name: 'Delete card Lone card permanently' }),
    );
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(callsTo(f, 'DELETE', '/cards/k8')).toHaveLength(0);
  });

  it('gives a Member card restore but no permanent delete and no column restore', async () => {
    serve(snapshot({ myRole: 'MEMBER' }));
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    await within(sheet).findByTestId('archived-card-k8');
    expect(
      within(sheet).getByRole('button', { name: 'Restore card Lone card' }),
    ).toBeInTheDocument();
    expect(within(sheet).queryByRole('button', { name: /^Delete card/ })).toBeNull();
    expect(within(sheet).queryByRole('button', { name: /^Restore column/ })).toBeNull();
  });

  it('shows a Viewer the archive read-only', async () => {
    serve(snapshot({ myRole: 'VIEWER' }));
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    await within(sheet).findByTestId('archived-card-k8');
    expect(within(sheet).getByTestId('archived-column-c9')).toBeInTheDocument();
    expect(within(sheet).queryByRole('button', { name: /^Restore/ })).toBeNull();
    expect(within(sheet).queryByRole('button', { name: /^Delete card/ })).toBeNull();
  });

  it('shows an Admin of an archived board the archive read-only', async () => {
    serve(snapshot({ archived: true }));
    renderAt(`/b/${BID}`);
    const sheet = await openArchive();
    await within(sheet).findByTestId('archived-card-k8');
    expect(within(sheet).queryByRole('button', { name: /^Restore/ })).toBeNull();
    expect(within(sheet).queryByRole('button', { name: /^Delete card/ })).toBeNull();
  });
});
