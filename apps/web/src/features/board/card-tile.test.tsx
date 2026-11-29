import { DndContext, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import { SortableContext } from '@dnd-kit/sortable';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithI18n } from '../../../test/i18n';
import { useBoardSensors } from './board-dnd';
import { CardTile } from './card-tile';
import { card, mockBoardLayout } from './test-helpers';

afterEach(() => vi.restoreAllMocks());

const tile = card('k1', 'c1', 'a0', { number: 7, title: 'Write spec', priority: 'HIGH' });

function Harness(props: {
  disabled?: boolean;
  onOpen: (id: string) => void;
  onDragStart: (e: DragStartEvent) => void;
  onDragEnd?: (e: DragEndEvent) => void;
}) {
  const sensors = useBoardSensors();
  return (
    <DndContext sensors={sensors} onDragStart={props.onDragStart} onDragEnd={props.onDragEnd}>
      <SortableContext items={['k1']}>
        <div data-column-index="0">
          <div data-index="0">
            <CardTile card={tile} disabled={props.disabled} onOpen={props.onOpen} />
          </div>
        </div>
      </SortableContext>
    </DndContext>
  );
}

const setup = (disabled = false) => {
  mockBoardLayout();
  const onOpen = vi.fn();
  const onDragStart = vi.fn();
  const onDragEnd = vi.fn();
  renderWithI18n(
    <Harness disabled={disabled} onOpen={onOpen} onDragStart={onDragStart} onDragEnd={onDragEnd} />,
  );
  return { onOpen, onDragStart, onDragEnd, el: screen.getByTestId('card-k1') };
};

describe('CardTile', () => {
  it('shows the title, number and priority, with the slots US4 fills', () => {
    const { el } = setup();
    expect(el).toHaveTextContent('Write spec');
    expect(el).toHaveTextContent('#7');
    expect(el).toHaveTextContent('High');
    for (const slot of ['labels', 'assignees', 'due-date', 'checklist']) {
      expect(el.querySelector(`[data-slot="card-${slot}"]`)).not.toBeNull();
    }
  });

  it('shows no priority badge for NONE', () => {
    mockBoardLayout();
    renderWithI18n(
      <DndContext>
        <SortableContext items={['k2']}>
          <CardTile card={card('k2', 'c1', 'a0')} onOpen={() => {}} />
        </SortableContext>
      </DndContext>,
    );
    expect(screen.getByTestId('card-k2').querySelector('[data-slot="card-priority"]')).toBeNull();
  });

  it('is focusable and opens on Enter or click', () => {
    const { el, onOpen, onDragStart } = setup();
    expect(el.tabIndex).toBe(0);
    el.focus();
    expect(el).toHaveFocus();
    fireEvent.keyDown(el, { key: 'Enter', code: 'Enter' });
    expect(onOpen).toHaveBeenCalledWith('k1');
    expect(onDragStart).not.toHaveBeenCalled();
    fireEvent.click(el);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('starts a keyboard drag on Space', () => {
    const { el, onOpen, onDragStart } = setup();
    el.focus();
    fireEvent.keyDown(el, { key: ' ', code: 'Space' });
    expect(onDragStart).toHaveBeenCalledWith(
      expect.objectContaining({ active: expect.objectContaining({ id: 'k1' }) }),
    );
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('cannot be dragged when disabled, but still opens', () => {
    const { el, onOpen, onDragStart } = setup(true);
    fireEvent.keyDown(el, { key: ' ', code: 'Space' });
    expect(onDragStart).not.toHaveBeenCalled();
    fireEvent.keyDown(el, { key: 'Enter', code: 'Enter' });
    expect(onOpen).toHaveBeenCalledWith('k1');
  });

  it('does not drop on Tab; only Space drops', async () => {
    const { el, onDragEnd } = setup();
    // dnd-kit reports the drop asynchronously.
    const press = async (code: string) =>
      act(async () => {
        fireEvent.keyDown(document.activeElement ?? window, { code });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    el.focus();
    await press('Space');
    await press('Tab');
    expect(onDragEnd).not.toHaveBeenCalled();
    await press('Space');
    expect(onDragEnd).toHaveBeenCalledTimes(1);
  });

  it('describes itself as sortable only when it can be dragged', () => {
    let { el } = setup();
    expect(el).toHaveAttribute('aria-roledescription', 'sortable');
    expect(el).toHaveAttribute('aria-describedby');
    cleanup();
    ({ el } = setup(true));
    expect(el).not.toHaveAttribute('aria-roledescription');
    expect(el).not.toHaveAttribute('aria-describedby');
    expect(el).not.toHaveAttribute('aria-disabled');
    expect(el.tabIndex).toBe(0);
  });
});
