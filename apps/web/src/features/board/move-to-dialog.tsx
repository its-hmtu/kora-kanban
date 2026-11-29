import type { CardSummary, ColumnDto } from '@kora/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { SelectField } from '@/features/settings/native-select';
import { useMoveCard, type MoveCardVariables } from './api';

/** Where in the target column the card goes: its top, its bottom, or right after a given card. */
export type Placement = 'top' | 'bottom' | { after: string };

/**
 * The move request for the chosen spot, or null when the card would stay exactly where it is.
 * Exact for any card of the column (the dialog lists all of them, not only the mounted ones).
 */
export function planMoveTo(
  lists: Record<string, string[]>,
  cardId: string,
  fromColumnId: string | null,
  toColumnId: string,
  placement: Placement,
): MoveCardVariables | null {
  const others = (lists[toColumnId] ?? []).filter((id) => id !== cardId);
  const index =
    placement === 'top'
      ? 0
      : placement === 'bottom'
        ? others.length
        : others.indexOf(placement.after) + 1;
  if (typeof placement === 'object' && index === 0) return null; // the anchor is gone
  if (fromColumnId === toColumnId && index === (lists[toColumnId] ?? []).indexOf(cardId)) {
    return null;
  }
  if (placement === 'top') {
    return others[0] === undefined
      ? { cardId, toColumnId }
      : { cardId, toColumnId, beforeCardId: others[0] };
  }
  if (placement === 'bottom') return { cardId, toColumnId };
  return { cardId, toColumnId, afterCardId: placement.after };
}

const encode = (placement: Placement) =>
  typeof placement === 'string' ? placement : `after:${placement.after}`;
const decode = (value: string): Placement =>
  value.startsWith('after:') ? { after: value.slice('after:'.length) } : (value as Placement);

interface MoveToDialogProps {
  boardId: string;
  /** The card being moved; the dialog is open while it is set. */
  card: CardSummary | null;
  /** Live columns, in order. */
  columns: ColumnDto[];
  /** Each column's cards in position order. */
  cardsByColumn: Record<string, CardSummary[]>;
  onClose: () => void;
  /**
   * Once the dialog has closed: bring the card into view in `columnId` (where it was moved to, or
   * where it still is) and focus it.
   */
  onReveal: (cardId: string, columnId: string) => void;
}

/**
 * "Move to...": the keyboard (and screen reader) alternative to dragging. Pick a column and an
 * exact spot in it (top, bottom or after any of its cards), then Move.
 */
export function MoveToDialog({
  boardId,
  card,
  columns,
  cardsByColumn,
  onClose,
  onReveal,
}: MoveToDialogProps) {
  const { t } = useTranslation('board');
  // Where the card is (or was moved to): the dialog has no card any more once it closes.
  const target = useRef<{ cardId: string; columnId: string } | null>(null);
  useEffect(() => {
    if (card?.columnId) target.current = { cardId: card.id, columnId: card.columnId };
  }, [card?.id, card?.columnId]);
  return (
    <Dialog open={!!card} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        onCloseAutoFocus={(event) => {
          // Back to the card's tile, not to the menu item that has gone.
          event.preventDefault();
          const reveal = target.current;
          target.current = null;
          if (reveal) onReveal(reveal.cardId, reveal.columnId);
        }}
      >
        {card ? (
          <MoveToForm
            key={card.id}
            boardId={boardId}
            card={card}
            columns={columns}
            cardsByColumn={cardsByColumn}
            onClose={onClose}
            onMoved={(columnId) => (target.current = { cardId: card.id, columnId })}
          />
        ) : (
          // Keeps the dialog labelled while it animates out.
          <DialogHeader>
            <DialogTitle>{t('moveTo.title')}</DialogTitle>
          </DialogHeader>
        )}
      </DialogContent>
    </Dialog>
  );
}

function MoveToForm({
  boardId,
  card,
  columns,
  cardsByColumn,
  onClose,
  onMoved,
}: Omit<MoveToDialogProps, 'card' | 'onReveal'> & {
  card: CardSummary;
  onMoved: (columnId: string) => void;
}) {
  const { t } = useTranslation('board');
  const move = useMoveCard(boardId);
  const idsOf = (columnId: string) => (cardsByColumn[columnId] ?? []).map((c) => c.id);
  const lists = Object.fromEntries(columns.map((c) => [c.id, idsOf(c.id)]));

  const here = card.columnId !== null && lists[card.columnId] ? card.columnId : columns[0]?.id;
  const [columnId, setColumnId] = useState(here ?? '');
  const previous = (): Placement => {
    const index = idsOf(card.columnId ?? '').indexOf(card.id);
    const before = index > 0 ? idsOf(card.columnId ?? '')[index - 1] : undefined;
    return before ? { after: before } : 'top';
  };
  const [placement, setPlacement] = useState<Placement>(previous);

  const targets = (cardsByColumn[columnId] ?? []).filter((c) => c.id !== card.id);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const plan = planMoveTo(lists, card.id, card.columnId, columnId, placement);
    if (!plan && typeof placement === 'object' && !lists[columnId]?.includes(placement.after)) {
      // The card to go after was moved or archived meanwhile: say so and let them pick again.
      toast.error(t('moveTo.anchorGone'));
      setPlacement('bottom');
      return;
    }
    if (plan) {
      move.mutate(plan);
      onMoved(columnId);
    }
    onClose();
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>{t('moveTo.titleFor', { title: card.title })}</DialogTitle>
        <DialogDescription>{t('moveTo.description')}</DialogDescription>
      </DialogHeader>
      <SelectField
        label={t('moveTo.column')}
        value={columnId}
        onChange={(event) => {
          setColumnId(event.target.value);
          setPlacement(event.target.value === card.columnId ? previous() : 'bottom');
        }}
      >
        {columns.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </SelectField>
      <SelectField
        label={t('moveTo.position')}
        value={encode(placement)}
        onChange={(event) => setPlacement(decode(event.target.value))}
      >
        <option value="top">{t('moveTo.top')}</option>
        <option value="bottom">{t('moveTo.bottom')}</option>
        {targets.map((c) => (
          <option key={c.id} value={`after:${c.id}`}>
            {t('moveTo.after', { number: c.number, title: c.title })}
          </option>
        ))}
      </SelectField>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t('moveTo.cancel')}
        </Button>
        <Button type="submit">{t('moveTo.submit')}</Button>
      </DialogFooter>
    </form>
  );
}
