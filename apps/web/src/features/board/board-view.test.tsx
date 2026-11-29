import type { BoardSnapshot } from '@kora/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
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

function serve(
  board: BoardSnapshot | Reply,
  handler: (path: string, init: RequestInit) => Reply | undefined = () => undefined,
) {
  return serveWorkspaces([workspace('Acme')], (path, init) => {
    if (path === `/boards/${BID}` && (init.method ?? 'GET') === 'GET') {
      return 'status' in board ? board : { status: 200, body: board };
    }
    return handler(path, init);
  }).fetchMock;
}

const columnTitles = () =>
  screen.getAllByTestId(/^column-c/).map((col) => within(col).getByRole('heading').textContent);
const cardsOf = (columnId: string) =>
  within(screen.getByTestId(`column-${columnId}`))
    .queryAllByTestId(/^card-/)
    .map((el) => el.getAttribute('data-testid')!.slice('card-'.length));
const sentBody = (f: ReturnType<typeof serve>, method: string, path: string) =>
  JSON.parse(String(callsTo(f, method, path)[0]![1]!.body)) as unknown;

/**
 * A key press on the focused element: dnd-kit's keyboard sensor starts from the tile or handle
 * and then listens on the window, which the event bubbles to.
 */
async function press(code: string) {
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, { code });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('board page', () => {
  it('shows the board with its columns in order and each column’s cards by position', async () => {
    const snap = snapshot();
    // The snapshot's cards are not sorted; the view groups and sorts them.
    snap.cards = [
      card('k2', 'c1', 'a1', { title: 'Review spec' }),
      card('k3', 'c2', 'a0'),
      card('k1', 'c1', 'a0', { title: 'Write spec' }),
    ];
    serve(snap);
    renderAt(`/b/${BID}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Roadmap' })).toBeInTheDocument();
    expect(columnTitles()).toEqual(['To Do', 'Done']);
    expect(cardsOf('c1')).toEqual(['k1', 'k2']);
    expect(cardsOf('c2')).toEqual(['k3']);
  });

  it('shows a not-found view for a board that is missing or not accessible', async () => {
    serve(apiError(404, 'NOT_FOUND'));
    renderAt(`/b/${BID}`);
    expect(await screen.findByText('Board not found')).toBeInTheDocument();
  });

  it('shows a load error with a retry', async () => {
    const fetchMock = serve(apiError(429, 'RATE_LIMITED'));
    renderAt(`/b/${BID}`);
    expect(await screen.findByText('The board could not be loaded.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(callsTo(fetchMock, 'GET', `/boards/${BID}`)).toHaveLength(2));
  });

  it('is read-only when archived: a notice and no editing or drag controls', async () => {
    serve(snapshot({ archived: true }));
    renderAt(`/b/${BID}`);
    expect(await screen.findByText('This board is archived and read-only.')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Add card|Actions for|Move column|Rename/ }),
    ).toBeNull();
  });

  it('shows a Viewer no editing or drag controls', async () => {
    serve(snapshot({ myRole: 'VIEWER' }));
    renderAt(`/b/${BID}`);
    await screen.findByTestId('card-k1');
    expect(
      screen.queryByRole('button', { name: /Add card|Actions for|Move column|Rename/ }),
    ).toBeNull();
  });

  it('opens a card on Enter', async () => {
    serve(snapshot());
    renderAt(`/b/${BID}`);
    const tile = await screen.findByTestId('card-k1');
    tile.focus();
    fireEvent.keyDown(tile, { key: 'Enter', code: 'Enter' });
    const dialog = await screen.findByRole('dialog', { name: 'Write spec' });
    expect(dialog).toHaveTextContent('#1');
  });

  it('moves a card to the next column with the keyboard (Space, ArrowRight, Space)', async () => {
    const fetchMock = serve(snapshot(), (path) =>
      path === '/cards/k1/move'
        ? { status: 200, body: { position: 'a1', boardVersion: '6' } }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const tile = await screen.findByTestId('card-k1');
    tile.focus();
    await press('Space');
    expect(await screen.findByText('Picked up card Write spec.')).toBeInTheDocument();
    await press('ArrowRight');
    await press('Space');
    await waitFor(() => expect(callsTo(fetchMock, 'POST', '/cards/k1/move')).toHaveLength(1));
    expect(sentBody(fetchMock, 'POST', '/cards/k1/move')).toMatchObject({ toColumnId: 'c2' });
    expect(
      await screen.findByText(/Card Write spec was dropped in column Done\./),
    ).toBeInTheDocument();
    // Optimistic: the card is in Done before the server answers or the snapshot is refetched.
    await waitFor(() => expect(cardsOf('c2')).toContain('k1'));
    // Focus follows the card into its new column (its old tile has gone).
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('card-k1')));
  });

  it('moves a card down within its column with the keyboard', async () => {
    const fetchMock = serve(snapshot(), (path) =>
      path === '/cards/k1/move'
        ? { status: 200, body: { position: 'a2', boardVersion: '6' } }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const tile = await screen.findByTestId('card-k1');
    tile.focus();
    await press('Space');
    await press('ArrowDown');
    await press('Space');
    await waitFor(() => expect(callsTo(fetchMock, 'POST', '/cards/k1/move')).toHaveLength(1));
    expect(sentBody(fetchMock, 'POST', '/cards/k1/move')).toEqual({
      toColumnId: 'c1',
      afterCardId: 'k2',
    });
  });

  it('cancels a keyboard drag on Escape without a request', async () => {
    const fetchMock = serve(snapshot());
    renderAt(`/b/${BID}`);
    const tile = await screen.findByTestId('card-k1');
    tile.focus();
    await press('Space');
    await press('ArrowRight');
    await press('Escape');
    expect(await screen.findByText('Moving card Write spec was cancelled.')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/cards/k1/move')).toHaveLength(0);
  });

  it('reorders columns with the keyboard from the column handle', async () => {
    const fetchMock = serve(snapshot(), (path, init) =>
      path === '/columns/c1' && init.method === 'PATCH'
        ? {
            status: 200,
            body: { id: 'c1', name: 'To Do', position: 'a2', category: 'TODO', boardVersion: '6' },
          }
        : undefined,
    );
    renderAt(`/b/${BID}`);
    const handle = await screen.findByRole('button', { name: 'Move column To Do' });
    handle.focus();
    await press('Space');
    expect(await screen.findByText('Picked up column To Do.')).toBeInTheDocument();
    await press('ArrowRight');
    await press('Space');
    await waitFor(() => expect(callsTo(fetchMock, 'PATCH', '/columns/c1')).toHaveLength(1));
    expect(sentBody(fetchMock, 'PATCH', '/columns/c1')).toEqual({ afterColumnId: 'c2' });
    await waitFor(() => expect(columnTitles()).toEqual(['Done', 'To Do']));
  });
});

describe('Add column', () => {
  const created = (id: string, name: string, position: string): Reply => ({
    status: 201,
    body: { id, name, position, category: 'TODO', boardVersion: '6' },
  });

  it('adds a column at the end of the row: Enter submits, the editor stays open for the next', async () => {
    const f = serve(snapshot(), (path, init) =>
      path === `/boards/${BID}/columns` && init.method === 'POST'
        ? created('c3', 'Review', 'a2')
        : undefined,
    );
    renderAt(`/b/${BID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add column' }));
    const input = screen.getByRole('textbox', { name: 'New column name' });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: '  Review ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(callsTo(f, 'POST', `/boards/${BID}/columns`)).toHaveLength(1));
    // No anchor: the API appends it after the last column.
    expect(sentBody(f, 'POST', `/boards/${BID}/columns`)).toEqual({ name: 'Review' });
    await waitFor(() => expect(columnTitles()).toEqual(['To Do', 'Done', 'Review']));
    expect(input).toHaveValue('');
  });

  it('Escape cancels without a request', async () => {
    const f = serve(snapshot());
    renderAt(`/b/${BID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add column' }));
    const input = screen.getByRole('textbox', { name: 'New column name' });
    fireEvent.change(input, { target: { value: 'Review' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'New column name' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add column' })).toHaveFocus();
    expect(callsTo(f, 'POST', `/boards/${BID}/columns`)).toHaveLength(0);
  });

  it('rejects an empty name without a request', async () => {
    const f = serve(snapshot());
    renderAt(`/b/${BID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add column' }));
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'New column name' }), { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter a column name.');
    expect(callsTo(f, 'POST', `/boards/${BID}/columns`)).toHaveLength(0);
  });

  it('shows a refused add inline and keeps the name', async () => {
    serve(snapshot(), (path) =>
      path === `/boards/${BID}/columns` ? apiError(500, 'INTERNAL') : undefined,
    );
    renderAt(`/b/${BID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add column' }));
    const input = screen.getByRole('textbox', { name: 'New column name' });
    fireEvent.change(input, { target: { value: 'Review' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong');
    expect(input).toHaveValue('Review');
  });

  it('is offered in the empty state of a board without columns', async () => {
    const f = serve(snapshot({ columns: [], cards: [] }), (path, init) =>
      path === `/boards/${BID}/columns` && init.method === 'POST'
        ? created('c1', 'To Do', 'a0')
        : undefined,
    );
    renderAt(`/b/${BID}`);
    expect(await screen.findByText('This board has no columns yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add column' }));
    const input = screen.getByRole('textbox', { name: 'New column name' });
    fireEvent.change(input, { target: { value: 'To Do' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(callsTo(f, 'POST', `/boards/${BID}/columns`)).toHaveLength(1));
    await waitFor(() => expect(columnTitles()).toEqual(['To Do']));
    expect(screen.queryByText('This board has no columns yet.')).toBeNull();
  });

  it('is not offered to a Viewer', async () => {
    serve(snapshot({ myRole: 'VIEWER' }));
    renderAt(`/b/${BID}`);
    await screen.findByTestId('card-k1');
    expect(screen.queryByRole('button', { name: 'Add column' })).toBeNull();
  });

  it('is not offered on an archived board', async () => {
    serve(snapshot({ archived: true }));
    renderAt(`/b/${BID}`);
    await screen.findByTestId('card-k1');
    expect(screen.queryByRole('button', { name: 'Add column' })).toBeNull();
  });
});
