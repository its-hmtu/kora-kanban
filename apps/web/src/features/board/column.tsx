import {
  COLUMN_NAME_MAX,
  CARD_TITLE_MAX,
  createCardSchema,
  createColumnSchema,
  type CardSummary,
  type ColumnCategory,
  type ColumnDto,
} from '@kora/shared';
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import { GripVertical, Plus } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { BoardAbilities } from './abilities';
import { useArchiveCard, useArchiveColumn, useCreateCard, useUpdateColumn } from './api';
import type { DragData } from './board-dnd';
import { CardMenu } from './card-menu';
import { CardTile } from './card-tile';
import { ColumnMenu } from './column-menu';
import { boardFailure } from './errors';

/** Estimated card height before measuring (px); rows are measured once rendered. */
const CARD_ESTIMATE = 72;
const CARD_GAP = 8;
/** Rows rendered beyond the visible ones, so short keyboard and pointer drags find neighbours. */
const OVERSCAN = 6;

/** Animation frames to wait for a revealed card's tile to mount after scrolling to it. */
const REVEAL_FRAMES = 10;

/** A request to scroll a column to one of its cards and focus it (e.g. after "Move to..."). */
export interface CardReveal {
  cardId: string;
  columnId: string;
}

/** The droppable id of a column's card list. */
export const columnBodyId = (columnId: string) => `column-body:${columnId}`;

export interface ColumnProps {
  boardId: string;
  column: ColumnDto;
  /** Its place on the board (exposed as `data-column-index`). */
  index: number;
  /** The column's cards in position order. */
  cards: CardSummary[];
  abilities: BoardAbilities;
  /** What is being dragged on the board: droppables of the other kind are disabled meanwhile. */
  dragType: 'card' | 'column' | null;
  activeCardId: string | null;
  onOpenCard: (cardId: string) => void;
  /** Opens the "Move to..." dialog for a card. */
  onMoveCard: (cardId: string) => void;
  /** A card of this column to scroll to and focus (the heading when it never mounts). */
  reveal?: CardReveal | null;
  /** Called once `reveal` has been handled. */
  onRevealed?: () => void;
}

/**
 * A board column: a sortable item dragged by its handle, with an inline-rename header, the actions
 * menu, a virtualized card list (also the drop target for appending) and the "Add card" composer.
 */
export function Column({
  boardId,
  column,
  index,
  cards,
  abilities,
  dragType,
  activeCardId,
  onOpenCard,
  onMoveCard,
  reveal = null,
  onRevealed,
}: ColumnProps) {
  const { t } = useTranslation('board');
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const update = useUpdateColumn(boardId);
  const archive = useArchiveColumn(boardId);
  const data: DragData = { type: 'column' };
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: column.id,
    data,
    disabled: { draggable: !abilities.writeColumns, droppable: dragType === 'card' },
  });

  const setCategory = async (category: ColumnCategory) => {
    setError(null);
    try {
      await update.mutateAsync({ columnId: column.id, category });
    } catch (err) {
      setError(boardFailure(err, t));
    }
  };
  const archiveColumn = async () => {
    setError(null);
    try {
      await archive.mutateAsync(column.id);
    } catch (err) {
      setError(boardFailure(err, t));
    }
  };

  return (
    <section
      ref={setNodeRef}
      data-testid={`column-${column.id}`}
      data-column-index={index}
      aria-labelledby={headingId}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        'bg-muted/60 flex w-72 shrink-0 flex-col self-start rounded-lg',
        isDragging && 'opacity-50',
      )}
    >
      <header className="flex items-center gap-1 p-2">
        {abilities.writeColumns ? (
          <Button
            ref={setActivatorNodeRef}
            variant="ghost"
            size="icon-xs"
            className="cursor-grab"
            {...attributes}
            {...listeners}
            aria-label={t('column.drag', { name: column.name })}
          >
            <GripVertical />
          </Button>
        ) : null}
        {renaming ? (
          <RenameInput
            name={column.name}
            pending={update.isPending}
            onCancel={() => {
              setRenaming(false);
              setError(null);
            }}
            onInvalid={setError}
            onSave={async (name) => {
              setError(null);
              try {
                await update.mutateAsync({ columnId: column.id, name });
                setRenaming(false);
              } catch (err) {
                setError(boardFailure(err, t));
              }
            }}
          />
        ) : (
          <h2
            ref={headingRef}
            id={headingId}
            tabIndex={-1}
            aria-label={column.name}
            // `focus:`, not `focus-visible:`: the focus is moved here programmatically.
            className="focus:ring-ring/50 min-w-0 flex-1 truncate rounded-sm text-sm font-semibold outline-none focus:ring-[3px]"
          >
            {abilities.writeColumns ? (
              <button
                type="button"
                aria-label={t('column.rename', { name: column.name })}
                className="max-w-full truncate rounded px-1 text-left hover:underline"
                onClick={() => setRenaming(true)}
              >
                {column.name}
              </button>
            ) : (
              <span className="px-1">{column.name}</span>
            )}
          </h2>
        )}
        <span className="text-muted-foreground shrink-0 text-xs">
          {t('column.cardCount', { count: cards.length })}
        </span>
        {abilities.writeColumns || abilities.archiveColumns ? (
          <ColumnMenu
            name={column.name}
            category={column.category}
            canEdit={abilities.writeColumns}
            canArchive={abilities.archiveColumns}
            onRename={() => setRenaming(true)}
            onSetCategory={(category) => void setCategory(category)}
            onArchive={archiveColumn}
          />
        ) : null}
      </header>
      {error ? (
        <p role="alert" className="text-destructive px-3 pb-2 text-xs">
          {error}
        </p>
      ) : null}
      <CardList
        boardId={boardId}
        column={column}
        cards={cards}
        abilities={abilities}
        dragType={dragType}
        activeCardId={activeCardId}
        onOpenCard={onOpenCard}
        onMoveCard={onMoveCard}
        reveal={reveal}
        onRevealed={(found) => {
          if (!found) headingRef.current?.focus();
          onRevealed?.();
        }}
      />
      {abilities.writeCards ? <CardComposer boardId={boardId} columnId={column.id} /> : null}
    </section>
  );
}

interface RenameInputProps {
  name: string;
  pending: boolean;
  onSave: (name: string) => Promise<void>;
  onCancel: () => void;
  onInvalid: (message: string) => void;
}

/** Enter (or leaving the field) saves, Escape cancels; an unchanged name just closes. */
function RenameInput({ name, pending, onSave, onCancel, onInvalid }: RenameInputProps) {
  const { t } = useTranslation('board');
  const [value, setValue] = useState(name);
  const done = useRef(false);

  const save = () => {
    if (done.current || pending) return;
    const parsed = createColumnSchema.shape.name.safeParse(value);
    if (!parsed.success) {
      const tooLong = parsed.error.issues.some((issue) => issue.code === 'too_big');
      onInvalid(
        tooLong
          ? t('column.errors.nameTooLong', { max: COLUMN_NAME_MAX })
          : t('column.errors.nameRequired'),
      );
      return;
    }
    if (parsed.data === name) {
      done.current = true;
      onCancel();
      return;
    }
    void onSave(parsed.data);
  };

  return (
    <Input
      autoFocus
      aria-label={t('column.nameLabel')}
      value={value}
      disabled={pending}
      className="h-8 flex-1"
      onChange={(event) => setValue(event.target.value)}
      onFocus={(event) => event.target.select()}
      onBlur={save}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          save();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          done.current = true;
          onCancel();
        }
      }}
    />
  );
}

type CardListProps = Pick<
  ColumnProps,
  | 'boardId'
  | 'column'
  | 'cards'
  | 'abilities'
  | 'dragType'
  | 'activeCardId'
  | 'onOpenCard'
  | 'onMoveCard'
> & {
  reveal: CardReveal | null;
  /** `found`: whether the card's tile was focused. */
  onRevealed: (found: boolean) => void;
};

/**
 * The column's cards, virtualized (SC-003): only the rows in view plus an overscan are mounted.
 * The dragged card is always kept mounted so a drag survives scrolling it out of view. Every card
 * stays in the SortableContext, but only mounted ones are drop targets: a drop lands next to a
 * visible card, or at the end via the list itself.
 */
function CardList({
  boardId,
  column,
  cards,
  abilities,
  dragType,
  activeCardId,
  onOpenCard,
  onMoveCard,
  reveal,
  onRevealed,
}: CardListProps) {
  const { t } = useTranslation('board');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const body: DragData = { type: 'column-body', columnId: column.id };
  const { setNodeRef, isOver } = useDroppable({
    id: columnBodyId(column.id),
    data: body,
    disabled: dragType === 'column',
  });
  const activeIndex = activeCardId ? cards.findIndex((c) => c.id === activeCardId) : -1;
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      return activeIndex < 0 || indexes.includes(activeIndex)
        ? indexes
        : [...indexes, activeIndex].sort((a, b) => a - b);
    },
    [activeIndex],
  );
  const virtualizer = useVirtualizer({
    count: cards.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => CARD_ESTIMATE,
    gap: CARD_GAP,
    overscan: OVERSCAN,
    getItemKey: (i) => cards[i]!.id,
    rangeExtractor,
  });

  // Scroll the card into the virtualized window, then focus its tile once it has mounted.
  const revealIndex = reveal ? cards.findIndex((c) => c.id === reveal.cardId) : -1;
  const revealed = useRef(onRevealed);
  useEffect(() => {
    revealed.current = onRevealed;
  });
  useEffect(() => {
    if (!reveal) return;
    if (revealIndex >= 0) virtualizer.scrollToIndex(revealIndex, { align: 'auto' });
    let frames = 0;
    let handle = 0;
    const attempt = () => {
      const tile = scrollRef.current?.querySelector<HTMLElement>(
        `[data-testid="card-${reveal.cardId}"]`,
      );
      if (tile) {
        tile.focus();
        revealed.current(true);
      } else if (++frames < REVEAL_FRAMES) {
        handle = requestAnimationFrame(attempt);
      } else {
        revealed.current(false);
      }
    };
    attempt();
    return () => cancelAnimationFrame(handle);
  }, [reveal, revealIndex, virtualizer]);

  return (
    <div
      ref={(node) => {
        scrollRef.current = node;
        setNodeRef(node);
      }}
      data-column-body=""
      role="list"
      aria-label={t('column.cards', { name: column.name })}
      className={cn(
        'max-h-[calc(100dvh-16rem)] min-h-12 overflow-y-auto px-2 pb-2',
        isOver && 'bg-accent/50 rounded-md',
      )}
    >
      <SortableContext items={cards.map((c) => c.id)} strategy={verticalListSortingStrategy}>
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((row) => {
            const card = cards[row.index]!;
            return (
              <div
                key={row.key}
                role="listitem"
                data-index={row.index}
                ref={virtualizer.measureElement}
                className="group absolute inset-x-0 top-0"
                style={{ transform: `translateY(${row.start}px)` }}
              >
                <CardRow
                  boardId={boardId}
                  card={card}
                  abilities={abilities}
                  dragType={dragType}
                  onOpenCard={onOpenCard}
                  onMoveCard={onMoveCard}
                />
              </div>
            );
          })}
        </div>
      </SortableContext>
    </div>
  );
}

/**
 * A card tile with its actions menu: "Move to..." for those who can move cards, "Archive" for
 * those who can archive them (neither on an archived board).
 */
function CardRow({
  boardId,
  card,
  abilities,
  dragType,
  onOpenCard,
  onMoveCard,
}: Pick<ColumnProps, 'boardId' | 'abilities' | 'dragType' | 'onOpenCard' | 'onMoveCard'> & {
  card: CardSummary;
}) {
  const { t } = useTranslation('board');
  const [menuOpen, setMenuOpen] = useState(false);
  const archive = useArchiveCard(boardId);
  const hasMenu = abilities.writeCards || abilities.archiveCards;
  const archiveCard = async (target: CardSummary) => {
    try {
      await archive.mutateAsync(target.id);
      toast.success(t('card.menu.archived', { title: target.title }));
    } catch (err) {
      toast.error(boardFailure(err, t));
    }
  };
  return (
    <>
      <CardTile
        card={card}
        disabled={!abilities.writeCards}
        dropDisabled={dragType === 'column'}
        onOpen={onOpenCard}
        onMenu={hasMenu ? () => setMenuOpen(true) : undefined}
      />
      {hasMenu ? (
        <CardMenu
          card={card}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          onMoveTo={abilities.writeCards ? onMoveCard : undefined}
          onArchive={abilities.archiveCards ? (c) => void archiveCard(c) : undefined}
        />
      ) : null}
    </>
  );
}

/** "Add card" at the bottom of the column: Enter adds and keeps it open, Escape closes it. */
function CardComposer({ boardId, columnId }: { boardId: string; columnId: string }) {
  const { t } = useTranslation('board');
  const create = useCreateCard(boardId);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const close = () => {
    setOpen(false);
    setTitle('');
    setError(null);
  };

  const submit = async () => {
    if (create.isPending) return;
    const parsed = createCardSchema.shape.title.safeParse(title);
    if (!parsed.success) {
      const tooLong = parsed.error.issues.some((issue) => issue.code === 'too_big');
      setError(tooLong ? t('column.composer.tooLong', { max: CARD_TITLE_MAX }) : null);
      return;
    }
    setError(null);
    try {
      await create.mutateAsync({ columnId, title: parsed.data });
      setTitle('');
      inputRef.current?.focus();
    } catch (err) {
      setError(boardFailure(err, t));
    }
  };

  if (!open) {
    return (
      <div className="p-2 pt-0">
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground w-full justify-start"
          onClick={() => setOpen(true)}
        >
          <Plus />
          {t('column.composer.open')}
        </Button>
      </div>
    );
  }
  return (
    <form
      className="space-y-2 p-2 pt-0"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Input
        ref={inputRef}
        autoFocus
        aria-label={t('column.composer.label')}
        placeholder={t('column.composer.label')}
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void submit();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            close();
          }
        }}
      />
      {error ? (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={create.isPending}>
          {t('column.composer.submit')}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={close}>
          {t('column.composer.cancel')}
        </Button>
      </div>
    </form>
  );
}
