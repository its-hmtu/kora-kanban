import type { CardPriority, CardSummary } from '@kora/shared';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import type { DragData } from './board-dnd';

const PRIORITY_VARIANT: Record<
  Exclude<CardPriority, 'NONE'>,
  'outline' | 'secondary' | 'default' | 'destructive'
> = {
  LOW: 'outline',
  MEDIUM: 'secondary',
  HIGH: 'default',
  URGENT: 'destructive',
};

/** The card's face: title, number, priority, and the slots US4 fills (labels, assignees, ...). */
export function CardFace({ card }: { card: CardSummary }) {
  const { t } = useTranslation('board');
  return (
    <>
      <div data-slot="card-labels" className="flex flex-wrap gap-1 empty:hidden" />
      <p className="text-sm font-medium break-words">{card.title}</p>
      <div className="text-muted-foreground flex items-center gap-2 text-xs">
        <span>{t('card.number', { number: card.number })}</span>
        {card.priority !== 'NONE' ? (
          <Badge data-slot="card-priority" variant={PRIORITY_VARIANT[card.priority]}>
            {t(`card.priority.${card.priority}`)}
          </Badge>
        ) : null}
        <span data-slot="card-due-date" className="empty:hidden" />
        <span data-slot="card-checklist" className="empty:hidden" />
        <span data-slot="card-assignees" className="ml-auto flex -space-x-1 empty:hidden" />
      </div>
    </>
  );
}

export const cardTileClass = 'bg-card space-y-1.5 rounded-md border p-2.5 shadow-xs';

interface CardTileProps {
  card: CardSummary;
  /** No dragging (the viewer cannot move cards); the tile still opens. */
  disabled?: boolean;
  /** Not a drop target (a column is being dragged). */
  dropDisabled?: boolean;
  onOpen: (cardId: string) => void;
  /** Opens the card's actions menu (context-menu key, Shift+F10 or right click). */
  onMenu?: () => void;
}

/**
 * A sortable card. It is focusable, opens on Enter or click, and starts a keyboard drag on Space
 * (see `useBoardSensors`); a pointer drag starts after a short movement, so a click still opens.
 */
export function CardTile({
  card,
  disabled = false,
  dropDisabled = false,
  onOpen,
  onMenu,
}: CardTileProps) {
  const data: DragData = { type: 'card', columnId: card.columnId ?? '' };
  const { attributes, listeners, setNodeRef, transform, transition, isDragging, active } =
    useSortable({ id: card.id, data, disabled: { draggable: disabled, droppable: dropDisabled } });
  return (
    <div
      ref={setNodeRef}
      data-testid={`card-${card.id}`}
      {...attributes}
      // The tile stays operable (it opens) even when it cannot be dragged; then it is a plain
      // button, without the sortable role description and drag instructions.
      aria-disabled={undefined}
      aria-roledescription={disabled ? undefined : attributes['aria-roledescription']}
      aria-describedby={disabled ? undefined : attributes['aria-describedby']}
      {...listeners}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !active) {
          event.preventDefault();
          onOpen(card.id);
          return;
        }
        if (
          onMenu &&
          !active &&
          (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
        ) {
          event.preventDefault();
          onMenu();
          return;
        }
        listeners?.onKeyDown?.(event);
      }}
      onContextMenu={
        onMenu
          ? (event) => {
              event.preventDefault();
              onMenu();
            }
          : undefined
      }
      onClick={() => onOpen(card.id)}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        cardTileClass,
        'focus-visible:ring-ring cursor-pointer outline-none focus-visible:ring-2',
        isDragging && 'opacity-40',
      )}
    >
      <CardFace card={card} />
    </div>
  );
}
