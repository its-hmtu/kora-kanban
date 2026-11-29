import type { CardSummary } from '@kora/shared';
import { DndContext } from '@dnd-kit/core';
import { SortableContext } from '@dnd-kit/sortable';
import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithI18n } from '../../../test/i18n';
import { apiError, resetAuthTestState, stubApi, type Reply } from '../auth/test-helpers';
import { callsTo } from '../workspaces/test-helpers';
import { queryClient } from '@/lib/query-client';
import { boardAbilities } from './abilities';
import { boardKey } from './api';
import { useBoardSensors } from './board-dnd';
import { Column } from './column';
import { BID, card, column, mockBoardLayout, snapshot } from './test-helpers';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() }, Toaster: () => null }));

beforeEach(() => {
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  resetAuthTestState();
  mockBoardLayout();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TODO = column('c1', 'To Do', 'a0');
const CARDS = [
  card('k1', 'c1', 'a0', { title: 'Write spec' }),
  card('k2', 'c1', 'a1', { title: 'Review spec' }),
];

function Harness({
  cards,
  role,
  archived,
}: {
  cards: CardSummary[];
  role: 'ADMIN' | 'MEMBER' | 'VIEWER';
  archived: boolean;
}) {
  const sensors = useBoardSensors();
  return (
    <DndContext sensors={sensors}>
      <SortableContext items={['c1']}>
        <Column
          boardId={BID}
          column={TODO}
          index={0}
          cards={cards}
          abilities={boardAbilities(role, archived)}
          dragType={null}
          activeCardId={null}
          onOpenCard={() => {}}
          onMoveCard={() => {}}
        />
      </SortableContext>
    </DndContext>
  );
}

function setup(
  {
    cards = CARDS,
    role = 'ADMIN',
    archived = false,
  }: { cards?: CardSummary[]; role?: 'ADMIN' | 'MEMBER' | 'VIEWER'; archived?: boolean } = {},
  handler: (path: string, init: RequestInit) => Reply | undefined = () => undefined,
) {
  queryClient.setQueryData(boardKey(BID), snapshot());
  const fetchMock = stubApi(handler);
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <Harness cards={cards} role={role} archived={archived} />
    </QueryClientProvider>,
  );
  return { fetchMock, col: screen.getByTestId('column-c1') };
}

const body = (f: ReturnType<typeof stubApi>, method: string, suffix: string) =>
  JSON.parse(String(callsTo(f, method, suffix)[0]![1]!.body)) as unknown;

const columnReply = (over: object = {}): Reply => ({
  status: 200,
  body: { ...TODO, ...over, boardVersion: '6' },
});

describe('Column', () => {
  it('shows the name, the card count and the cards in order', () => {
    const { col } = setup();
    expect(within(col).getByRole('heading', { name: 'To Do' })).toBeInTheDocument();
    expect(col).toHaveTextContent('2 cards');
    const titles = within(col)
      .getAllByTestId(/^card-/)
      .map((el) => el.textContent);
    expect(titles[0]).toContain('Write spec');
    expect(titles[1]).toContain('Review spec');
  });

  it('renames inline: Enter saves, Escape cancels', async () => {
    const { fetchMock, col } = setup({}, (path, init) =>
      path === '/columns/c1' && init.method === 'PATCH'
        ? columnReply({ name: 'Backlog' })
        : undefined,
    );
    fireEvent.click(within(col).getByRole('button', { name: 'Rename column To Do' }));
    let input = within(col).getByRole('textbox', { name: 'Column name' });
    expect(input).toHaveValue('To Do');
    fireEvent.change(input, { target: { value: 'Nope' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(within(col).queryByRole('textbox', { name: 'Column name' })).toBeNull();
    expect(callsTo(fetchMock, 'PATCH', '/columns/c1')).toHaveLength(0);

    fireEvent.click(within(col).getByRole('button', { name: 'Rename column To Do' }));
    input = within(col).getByRole('textbox', { name: 'Column name' });
    fireEvent.change(input, { target: { value: ' Backlog ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(callsTo(fetchMock, 'PATCH', '/columns/c1')).toHaveLength(1));
    expect(body(fetchMock, 'PATCH', '/columns/c1')).toEqual({ name: 'Backlog' });
    await waitFor(() =>
      expect(within(col).queryByRole('textbox', { name: 'Column name' })).toBeNull(),
    );
  });

  it('rejects an empty or unchanged name without a request', () => {
    const { fetchMock, col } = setup();
    fireEvent.click(within(col).getByRole('button', { name: 'Rename column To Do' }));
    const input = within(col).getByRole('textbox', { name: 'Column name' });
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(within(col).getByRole('alert')).toHaveTextContent('Enter a column name.');
    fireEvent.change(input, { target: { value: 'To Do' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(within(col).queryByRole('textbox')).toBeNull();
    expect(callsTo(fetchMock, 'PATCH', '/columns/c1')).toHaveLength(0);
  });

  it('shows the archived-board error when a rename is refused', async () => {
    const { col } = setup({}, (path) =>
      path === '/columns/c1' ? apiError(409, 'CONFLICT', { reason: 'BOARD_ARCHIVED' }) : undefined,
    );
    fireEvent.click(within(col).getByRole('button', { name: 'Rename column To Do' }));
    const input = within(col).getByRole('textbox', { name: 'Column name' });
    fireEvent.change(input, { target: { value: 'Backlog' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await within(col).findByRole('alert')).toHaveTextContent(
      'This board is archived and read-only.',
    );
  });

  it('menu: Rename opens the inline editor', async () => {
    const { col } = setup();
    fireEvent.keyDown(within(col).getByRole('button', { name: 'Actions for column To Do' }), {
      key: 'Enter',
    });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    expect(await within(col).findByRole('textbox', { name: 'Column name' })).toBeInTheDocument();
  });

  it('menu: Set category sends the chosen category', async () => {
    const { fetchMock, col } = setup({}, (path) =>
      path === '/columns/c1' ? columnReply({ category: 'DONE' }) : undefined,
    );
    fireEvent.keyDown(within(col).getByRole('button', { name: 'Actions for column To Do' }), {
      key: 'Enter',
    });
    const group = await screen.findByRole('group', { name: 'Set category' });
    expect(within(group).getByRole('menuitemradio', { name: 'To do' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.click(within(group).getByRole('menuitemradio', { name: 'Done' }));
    await waitFor(() => expect(callsTo(fetchMock, 'PATCH', '/columns/c1')).toHaveLength(1));
    expect(body(fetchMock, 'PATCH', '/columns/c1')).toEqual({ category: 'DONE' });
  });

  it('menu: Archive asks for confirmation first', async () => {
    const { fetchMock, col } = setup({}, (path) =>
      path === '/columns/c1/archive'
        ? {
            status: 200,
            body: { ...TODO, archivedAt: '2026-02-01T00:00:00.000Z', boardVersion: '6' },
          }
        : undefined,
    );
    fireEvent.keyDown(within(col).getByRole('button', { name: 'Actions for column To Do' }), {
      key: 'Enter',
    });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Archive' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Archive column To Do?' });
    expect(callsTo(fetchMock, 'POST', '/columns/c1/archive')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(callsTo(fetchMock, 'POST', '/columns/c1/archive')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('adds cards from the composer and stays open for the next one', async () => {
    const { fetchMock, col } = setup({}, (path) =>
      path === '/columns/c1/cards'
        ? { status: 201, body: { ...card('k9', 'c1', 'a2', { title: 'New' }), boardVersion: '6' } }
        : undefined,
    );
    fireEvent.click(within(col).getByRole('button', { name: 'Add card' }));
    const input = within(col).getByRole('textbox', { name: 'Card title' });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'New' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(callsTo(fetchMock, 'POST', '/columns/c1/cards')).toHaveLength(1));
    expect(body(fetchMock, 'POST', '/columns/c1/cards')).toEqual({ title: 'New' });
    await waitFor(() => expect(input).toHaveValue(''));
    expect(within(col).getByRole('textbox', { name: 'Card title' })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(within(col).queryByRole('textbox', { name: 'Card title' })).toBeNull();
    expect(within(col).getByRole('button', { name: 'Add card' })).toBeInTheDocument();
  });

  it('keeps the composer text and shows an error when adding fails', async () => {
    const { col } = setup({}, (path) =>
      path === '/columns/c1/cards' ? apiError(500, 'INTERNAL') : undefined,
    );
    fireEvent.click(within(col).getByRole('button', { name: 'Add card' }));
    const input = within(col).getByRole('textbox', { name: 'Card title' });
    fireEvent.change(input, { target: { value: 'New' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await within(col).findByRole('alert')).toHaveTextContent('Something went wrong');
    expect(input).toHaveValue('New');
  });

  it('offers a Member card and column controls but not Archive', async () => {
    const { col } = setup({ role: 'MEMBER' });
    expect(within(col).getByRole('button', { name: 'Add card' })).toBeInTheDocument();
    expect(within(col).getByRole('button', { name: 'Move column To Do' })).toBeInTheDocument();
    fireEvent.keyDown(within(col).getByRole('button', { name: 'Actions for column To Do' }), {
      key: 'Enter',
    });
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Archive' })).toBeNull();
  });

  it('shows a Viewer no controls', () => {
    const { col } = setup({ role: 'VIEWER' });
    expect(within(col).getByRole('heading', { name: 'To Do' })).toBeInTheDocument();
    expect(
      within(col).queryByRole('button', { name: /Rename|Actions|Add card|Move column/ }),
    ).toBeNull();
    // Cards stay focusable so they can be opened.
    expect(within(col).getByTestId('card-k1').tabIndex).toBe(0);
  });

  it('renders only the cards in view (virtualized)', () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      card(`m${i}`, 'c1', `a${String(i).padStart(3, '0')}`, { title: `Task ${i}` }),
    );
    const { col } = setup({ cards: many });
    const rendered = within(col).getAllByTestId(/^card-/);
    // 600px of 80px rows plus overscan; nowhere near all 300.
    expect(rendered.length).toBeGreaterThan(5);
    expect(rendered.length).toBeLessThan(30);
    expect(within(col).getByTestId('card-m0')).toBeInTheDocument();
    expect(within(col).queryByTestId('card-m299')).toBeNull();
    expect(col).toHaveTextContent('300 cards');
  });

  it('the heading (focused when a revealed card never mounts) shows a focus ring', () => {
    const { col } = setup();
    const heading = within(col).getByRole('heading', { name: 'To Do' });
    expect(heading.tabIndex).toBe(-1);
    // `focus:` rather than `focus-visible:`: the focus is moved there programmatically.
    expect(heading).toHaveClass('outline-none', 'focus:ring-[3px]');
  });
});

describe('Card menu: Archive', () => {
  const openCardMenu = async (col: HTMLElement, title: string) => {
    fireEvent.keyDown(within(col).getByRole('button', { name: `Actions for card ${title}` }), {
      key: 'Enter',
    });
    return screen.findByRole('menu');
  };
  const archived = (id: string): Reply => ({
    status: 200,
    body: {
      ...card(id, 'c1', 'a0', { title: 'Write spec' }),
      boardId: BID,
      description: null,
      startDate: null,
      completedAt: null,
      archivedAt: '2026-02-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      boardVersion: '6',
    },
  });

  it('archives the card and confirms with a toast', async () => {
    const { fetchMock, col } = setup({}, (path, init) =>
      path === '/cards/k1/archive' && init.method === 'POST' ? archived('k1') : undefined,
    );
    const menu = await openCardMenu(col, 'Write spec');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Archive' }));
    await waitFor(() => expect(callsTo(fetchMock, 'POST', '/cards/k1/archive')).toHaveLength(1));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Card Write spec archived.'));
    expect(
      queryClient.getQueryData<{ cards: CardSummary[] }>(boardKey(BID))!.cards.map((c) => c.id),
    ).toEqual(['k2', 'k3']);
  });

  it('toasts a refused archive', async () => {
    setup({}, (path) =>
      path === '/cards/k1/archive'
        ? apiError(409, 'CONFLICT', { reason: 'BOARD_ARCHIVED' })
        : undefined,
    );
    const menu = await openCardMenu(screen.getByTestId('column-c1'), 'Write spec');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Archive' }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('This board is archived and read-only.'),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('is offered to a Member', async () => {
    const { col } = setup({ role: 'MEMBER' });
    const menu = await openCardMenu(col, 'Write spec');
    expect(within(menu).getByRole('menuitem', { name: 'Archive' })).toBeInTheDocument();
  });

  it('is not offered to a Viewer', () => {
    const { col } = setup({ role: 'VIEWER' });
    expect(within(col).queryByRole('button', { name: /^Actions for card/ })).toBeNull();
  });

  it('is not offered on an archived board', () => {
    const { col } = setup({ archived: true });
    expect(within(col).queryByRole('button', { name: /^Actions for card/ })).toBeNull();
  });
});
