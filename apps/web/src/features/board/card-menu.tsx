import type { CardSummary } from '@kora/shared';
import { Ellipsis } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface CardMenuProps {
  card: CardSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "Move to..." (omitted for those who cannot move cards). */
  onMoveTo?: (cardId: string) => void;
  /** "Archive" (omitted for those who cannot archive cards). */
  onArchive?: (card: CardSummary) => void;
}

/**
 * The card's actions menu (a sibling of the tile, so its events never reach the tile's drag and
 * open handlers). It opens from its button, from the tile's context-menu key or Shift+F10, and
 * from a right click.
 */
export function CardMenu({ card, open, onOpenChange, onMoveTo, onArchive }: CardMenuProps) {
  const { t } = useTranslation('board');
  return (
    // Not modal, so the dialog an item opens gets the focus and pointer cleanly.
    <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="absolute top-1 right-1 opacity-0 group-hover:opacity-100 [@media(hover:none)]:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
          aria-label={t('card.menu.trigger', { title: card.title })}
        >
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {onMoveTo ? (
          <DropdownMenuItem onSelect={() => onMoveTo(card.id)}>
            {t('card.menu.moveTo')}
          </DropdownMenuItem>
        ) : null}
        {onArchive ? (
          <DropdownMenuItem onSelect={() => onArchive(card)}>
            {t('card.menu.archive')}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
