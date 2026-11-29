import type { BoardRole, BoardSnapshot, CardSummary, ColumnDto } from '@kora/shared';
import { vi } from 'vitest';

export const BID = 'b1';

export const card = (
  id: string,
  columnId: string,
  position: string,
  over: Partial<CardSummary> = {},
): CardSummary => ({
  id,
  number: 1,
  title: `Card ${id}`,
  columnId,
  position,
  priority: 'NONE',
  dueDate: null,
  assigneeIds: [],
  labelIds: [],
  checklistProgress: { done: 0, total: 0 },
  commentCount: 0,
  attachmentCount: 0,
  isBlocked: false,
  ...over,
});

export const column = (id: string, name: string, position: string): ColumnDto => ({
  id,
  name,
  position,
  category: 'TODO',
});

/** Two columns: To Do (k1, k2) and Done (k3). */
export const snapshot = (
  over: Partial<BoardSnapshot> & { myRole?: BoardRole; archived?: boolean } = {},
): BoardSnapshot => {
  const { archived, ...rest } = over;
  return {
    board: {
      id: BID,
      workspaceId: 'id-acme',
      name: 'Roadmap',
      visibility: 'PRIVATE',
      mode: 'KANBAN',
      archivedAt: archived ? '2026-02-01T00:00:00.000Z' : null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    columns: [column('c1', 'To Do', 'a0'), column('c2', 'Done', 'a1')],
    labels: [],
    members: [],
    cards: [
      card('k1', 'c1', 'a0', { number: 1, title: 'Write spec' }),
      card('k2', 'c1', 'a1', { number: 2, title: 'Review spec' }),
      card('k3', 'c2', 'a0', { number: 3, title: 'Ship it' }),
    ],
    boardVersion: '5',
    myRole: 'ADMIN',
    ...rest,
  };
};

/**
 * jsdom has no layout. This gives the board a simple one: column `i` spans x = 300i..300i+280,
 * its card list starts at y = 100 and card `j` (the `data-index` of its virtual row) sits at
 * y = 100 + 80j with height 72. Scroll containers are `viewport` px tall, so the virtualizer
 * renders the cards that fit plus its overscan. The drag overlay starts on the dragged card or
 * column. Restore with `vi.restoreAllMocks()`.
 */
export function mockBoardLayout(viewport = 600) {
  const columnIndex = (el: Element) => {
    const host = el.closest('[data-column-index]');
    return host ? Number(host.getAttribute('data-column-index')) : -1;
  };
  const rect = (left: number, top: number, width: number, height: number) =>
    ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute('data-column-body') ? viewport : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute('data-index') ? 72 : 0;
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element,
  ): DOMRect {
    // The drag overlay (dnd-kit measures its first child) starts where the dragged item
    // (aria-pressed) is.
    if (this.matches('[data-drag-overlay]') || this.querySelector(':scope > [data-drag-overlay]')) {
      const source = document.querySelector('[aria-pressed="true"]');
      const handle = source?.closest('[data-index]')
        ? source
        : source?.closest('[data-column-index]');
      return handle ? handle.getBoundingClientRect() : rect(0, 0, 0, 0);
    }
    const col = columnIndex(this);
    if (col < 0) return rect(0, 0, 0, 0);
    const row = this.closest('[data-index]');
    if (row)
      return rect(300 * col + 10, 100 + 80 * Number(row.getAttribute('data-index')), 260, 72);
    if (this.hasAttribute('data-column-body')) return rect(300 * col, 100, 280, viewport);
    return rect(300 * col, 0, 280, 100 + viewport);
  });
  Element.prototype.scrollIntoView ??= () => {};
}
