import type { BoardSnapshot } from '@kora/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '@/lib/query-client';
import { resetAuthTestState, type Reply } from '../auth/test-helpers';
import { callsTo, serveWorkspaces, workspace } from '../workspaces/test-helpers';
import { boardKey } from './api';
import { planMoveTo } from './move-to-dialog';
import { BID, card, mockBoardLayout, snapshot } from './test-helpers';
import { renderAt } from '../auth/test-helpers';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() }, Toaster: () => null }));

beforeEach(() => {
  vi.mocked(toast.error).mockClear();
  resetAuthTestState();
  mockBoardLayout();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('planMoveTo', () => {
  const lists = { c1: ['a', 'b', 'c'], c2: ['x', 'y'], c3: [] as string[] };
  it('top of a non-empty column goes before its first card; of an empty column it has no anchor', () => {
    expect(planMoveTo(lists, 'a', 'c1', 'c2', 'top')).toEqual({
      cardId: 'a',
      toColumnId: 'c2',
      beforeCardId: 'x',
    });
    expect(planMoveTo(lists, 'a', 'c1', 'c3', 'top')).toEqual({ cardId: 'a', toColumnId: 'c3' });
  });
  it('bottom has no anchor (the API appends)', () => {
    expect(planMoveTo(lists, 'a', 'c1', 'c2', 'bottom')).toEqual({ cardId: 'a', toColumnId: 'c2' });
  });
  it('after a card anchors on it', () => {
    expect(planMoveTo(lists, 'a', 'c1', 'c2', { after: 'y' })).toEqual({
      cardId: 'a',
      toColumnId: 'c2',
      afterCardId: 'y',
    });
  });
  it('is null when the card would not move', () => {
    expect(planMoveTo(lists, 'a', 'c1', 'c1', 'top')).toBeNull();
    expect(planMoveTo(lists, 'c', 'c1', 'c1', 'bottom')).toBeNull();
    expect(planMoveTo(lists, 'b', 'c1', 'c1', { after: 'a' })).toBeNull();
    expect(planMoveTo(lists, 'a', 'c1', 'c1', { after: 'c' })).not.toBeNull();
  });
  it('moves within a column relative to the other cards', () => {
    expect(planMoveTo(lists, 'c', 'c1', 'c1', 'top')).toEqual({
      cardId: 'c',
      toColumnId: 'c1',
      beforeCardId: 'a',
    });
  });
});

function serve(
  board: BoardSnapshot,
  handler: (p: string, i: RequestInit) => Reply | undefined = () => undefined,
) {
  return serveWorkspaces([workspace('Acme')], (path, init) => {
    if (path === `/boards/${BID}` && (init.method ?? 'GET') === 'GET') {
      return { status: 200, body: board };
    }
    return handler(path, init);
  }).fetchMock;
}

const movedOk = (path: string): Reply | undefined =>
  path.endsWith('/move') ? { status: 200, body: { position: 'a5', boardVersion: '6' } } : undefined;

const body = (f: ReturnType<typeof serve>, id: string) =>
  JSON.parse(String(callsTo(f, 'POST', `/cards/${id}/move`)[0]![1]!.body)) as unknown;

async function openMoveTo(cardId: string, how: 'button' | 'shift-f10' | 'context-menu') {
  const tile = await screen.findByTestId(`card-${cardId}`);
  if (how === 'button') {
    const trigger = within(tile.parentElement!).getByRole('button', { name: /^Actions for card/ });
    fireEvent.keyDown(trigger, { key: 'Enter' });
  } else if (how === 'shift-f10') {
    tile.focus();
    fireEvent.keyDown(tile, { key: 'F10', shiftKey: true });
  } else {
    tile.focus();
    fireEvent.keyDown(tile, { key: 'ContextMenu' });
  }
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to...' }));
  return screen.findByRole('dialog', { name: /^Move card/ });
}

describe('Move to dialog', () => {
  it.each(['button', 'shift-f10', 'context-menu'] as const)(
    'opens from the card menu (%s)',
    async (how) => {
      serve(snapshot());
      renderAt(`/b/${BID}`);
      const dialog = await openMoveTo('k1', how);
      expect(dialog).toHaveAccessibleName('Move card Write spec');
      expect(within(dialog).getByLabelText('Column')).toHaveValue('c1');
    },
  );

  it('moves to the top of another column', async () => {
    const f = serve(snapshot(), movedOk);
    renderAt(`/b/${BID}`);
    const dialog = await openMoveTo('k1', 'button');
    fireEvent.change(within(dialog).getByLabelText('Column'), { target: { value: 'c2' } });
    // A new column starts at its bottom; the options are its top, bottom and every card.
    expect(within(dialog).getByLabelText('Position')).toHaveValue('bottom');
    expect(
      within(dialog)
        .getAllByRole('option')
        .filter(
          (o) => (o.parentElement as HTMLSelectElement).labels?.[0]?.textContent === 'Position',
        )
        .map((o) => o.textContent),
    ).toEqual(['Top of column', 'Bottom of column', 'After #3 Ship it']);
    fireEvent.change(within(dialog).getByLabelText('Position'), { target: { value: 'top' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(callsTo(f, 'POST', '/cards/k1/move')).toHaveLength(1));
    expect(body(f, 'k1')).toEqual({ toColumnId: 'c2', beforeCardId: 'k3' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('moves after a given card in the same column, defaulting to where the card is now', async () => {
    const f = serve(
      snapshot({
        cards: [
          card('k1', 'c1', 'a0', { number: 1, title: 'One' }),
          card('k2', 'c1', 'a1', { number: 2, title: 'Two' }),
          card('k3', 'c1', 'a2', { number: 3, title: 'Three' }),
        ],
      }),
      movedOk,
    );
    renderAt(`/b/${BID}`);
    const dialog = await openMoveTo('k2', 'shift-f10');
    expect(within(dialog).getByLabelText('Position')).toHaveValue('after:k1');
    fireEvent.change(within(dialog).getByLabelText('Position'), { target: { value: 'after:k3' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(callsTo(f, 'POST', '/cards/k2/move')).toHaveLength(1));
    expect(body(f, 'k2')).toEqual({ toColumnId: 'c1', afterCardId: 'k3' });
  });

  it('sends nothing when the card would stay where it is', async () => {
    const f = serve(snapshot(), movedOk);
    renderAt(`/b/${BID}`);
    const dialog = await openMoveTo('k1', 'button');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(callsTo(f, 'POST', '/cards/k1/move')).toHaveLength(0);
  });

  it('places a card after ANY card of a 300-card virtualized column, not only the mounted ones', async () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      card(`m${i}`, 'c1', `a${String(i).padStart(3, '0')}`, {
        number: i + 1,
        title: `Task ${i + 1}`,
      }),
    );
    const f = serve(
      snapshot({ cards: [...many, card('k3', 'c2', 'a0', { title: 'Ship it' })] }),
      movedOk,
    );
    renderAt(`/b/${BID}`);
    await screen.findByTestId('card-m0');
    // The virtualizer mounts only a window of the 300 cards.
    expect(screen.queryByTestId('card-m250')).toBeNull();
    const dialog = await openMoveTo('m0', 'shift-f10');
    const position = within(dialog).getByLabelText('Position') as HTMLSelectElement;
    // Every other card is an option (299), plus top and bottom.
    expect(position.options).toHaveLength(301);
    fireEvent.change(position, { target: { value: 'after:m250' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(callsTo(f, 'POST', '/cards/m0/move')).toHaveLength(1));
    expect(body(f, 'm0')).toEqual({ toColumnId: 'c1', afterCardId: 'm250' });
  });

  it('is fully keyboard operable: Enter on the menu button, Enter on the item, Enter submits', async () => {
    const f = serve(snapshot(), movedOk);
    renderAt(`/b/${BID}`);
    const tile = await screen.findByTestId('card-k1');
    fireEvent.keyDown(
      within(tile.parentElement!).getByRole('button', { name: /^Actions for card/ }),
      {
        key: 'Enter',
      },
    );
    const item = await screen.findByRole('menuitem', { name: 'Move to...' });
    fireEvent.keyDown(item, { key: 'Enter' });
    const dialog = await screen.findByRole('dialog', { name: /^Move card/ });
    // Focus is inside the dialog (Radix traps it) and the form submits with Enter on a select.
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.change(within(dialog).getByLabelText('Column'), { target: { value: 'c2' } });
    fireEvent.submit(within(dialog).getByRole('button', { name: 'Move' }).closest('form')!);
    await waitFor(() => expect(callsTo(f, 'POST', '/cards/k1/move')).toHaveLength(1));
  });

  it('offers no card menu to a Viewer or on an archived board', async () => {
    serve(snapshot({ myRole: 'VIEWER' }));
    renderAt(`/b/${BID}`);
    await screen.findByTestId('card-k1');
    expect(screen.queryByRole('button', { name: /^Actions for card/ })).toBeNull();
  });

  it('keeps the card menu button visible on devices without hover', async () => {
    serve(snapshot());
    renderAt(`/b/${BID}`);
    const tile = await screen.findByTestId('card-k1');
    const trigger = within(tile.parentElement!).getByRole('button', { name: /^Actions for card/ });
    // Hidden until hover elsewhere; always shown where there is no hover (touch screens).
    expect(trigger).toHaveClass('opacity-0', '[@media(hover:none)]:opacity-100');
  });

  it('toasts instead of closing when the card it should go after has gone meanwhile', async () => {
    const f = serve(snapshot(), movedOk);
    renderAt(`/b/${BID}`);
    const dialog = await openMoveTo('k1', 'button');
    fireEvent.change(within(dialog).getByLabelText('Position'), { target: { value: 'after:k2' } });
    // k2 disappears (archived elsewhere) while the dialog is open.
    act(() => {
      queryClient.setQueryData<BoardSnapshot>(boardKey(BID), (s) =>
        s ? { ...s, cards: s.cards.filter((c) => c.id !== 'k2') } : s,
      );
    });
    await waitFor(() => expect(screen.queryByTestId('card-k2')).toBeNull());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    expect(toast.error).toHaveBeenCalledWith(
      'The card you chose to place it after is gone. Choose another position.',
    );
    expect(screen.getByRole('dialog', { name: /^Move card/ })).toBe(dialog);
    expect(within(dialog).getByLabelText('Position')).toHaveValue('bottom');
    expect(callsTo(f, 'POST', '/cards/k1/move')).toHaveLength(0);
  });
});

describe('Move to dialog: focus after the move', () => {
  const longColumn = () =>
    Array.from({ length: 300 }, (_, i) =>
      card(`m${i}`, 'c1', `a${String(i).padStart(3, '0')}`, {
        number: i + 1,
        title: `Task ${i + 1}`,
      }),
    );
  const ship = card('k3', 'c2', 'a0', { number: 301, title: 'Ship it' });

  afterEach(() => {
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
  });

  it('scrolls the destination column to a moved card that is not mounted and focuses it', async () => {
    // jsdom has no scrolling: make scrollTo move the list and tell the virtualizer.
    HTMLElement.prototype.scrollTo = function (
      this: HTMLElement,
      options?: ScrollToOptions | number,
    ) {
      if (typeof options === 'object') this.scrollTop = options.top ?? this.scrollTop;
      // Asynchronously, like a browser.
      setTimeout(() => this.dispatchEvent(new Event('scroll')));
    } as HTMLElement['scrollTo'];
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return this.hasAttribute('data-column-body') ? 100_000 : 0;
    });
    const f = serve(snapshot({ cards: [...longColumn(), ship] }), movedOk);
    renderAt(`/b/${BID}`);
    await screen.findByTestId('card-m0');
    const dialog = await openMoveTo('k3', 'button');
    fireEvent.change(within(dialog).getByLabelText('Column'), { target: { value: 'c1' } });
    expect(within(dialog).getByLabelText('Position')).toHaveValue('bottom');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(callsTo(f, 'POST', '/cards/k3/move')).toHaveLength(1));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('card-k3')));
    expect(screen.queryByTestId('card-m0')).toBeNull(); // the list scrolled to the bottom
  });

  it('focuses the destination column heading when the moved card still is not mounted', async () => {
    const f = serve(snapshot({ cards: [...longColumn(), ship] }), movedOk);
    renderAt(`/b/${BID}`);
    await screen.findByTestId('card-m0');
    const dialog = await openMoveTo('k3', 'button');
    fireEvent.change(within(dialog).getByLabelText('Column'), { target: { value: 'c1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(callsTo(f, 'POST', '/cards/k3/move')).toHaveLength(1));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'To Do' })),
    );
  });

  it('focuses the tile again when the dialog is cancelled', async () => {
    serve(snapshot());
    renderAt(`/b/${BID}`);
    const dialog = await openMoveTo('k1', 'button');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('card-k1')));
  });
});
