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
  onMoveTo: (cardId: string) => void;
}

/**
 * The card's actions menu (a sibling of the tile, so its events never reach the tile's drag and
 * open handlers). It opens from its button, from the tile's context-menu key or Shift+F10, and
 * from a right click.
 */
export function CardMenu({ card, open, onOpenChange, onMoveTo }: CardMenuProps) {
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
        <DropdownMenuItem onSelect={() => onMoveTo(card.id)}>
          {t('card.menu.moveTo')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
