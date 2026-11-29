import { COLUMN_CATEGORIES, type ColumnCategory } from '@kora/shared';
import { Ellipsis } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface ColumnMenuProps {
  name: string;
  category: ColumnCategory;
  /** Rename and Set category. */
  canEdit: boolean;
  canArchive: boolean;
  onRename: () => void;
  onSetCategory: (category: ColumnCategory) => void;
  /** Settles when the archive request does; the confirmation closes then. */
  onArchive: () => Promise<void>;
}

/** The column's actions menu: Rename, Set category, and Archive (after a confirmation). */
export function ColumnMenu({
  name,
  category,
  canEdit,
  canArchive,
  onRename,
  onSetCategory,
  onArchive,
}: ColumnMenuProps) {
  const { t } = useTranslation('board');
  const categoryLabel = useId();
  const [confirming, setConfirming] = useState(false);
  const [archiving, setArchiving] = useState(false);
  // Rename focuses the inline editor: the menu must not take the focus back to its trigger.
  const keepFocus = useRef(false);

  const confirmArchive = async () => {
    setArchiving(true);
    try {
      await onArchive();
    } finally {
      setArchiving(false);
      setConfirming(false);
    }
  };

  return (
    <>
      {/* Not modal, so a dialog opened from an item gets the focus and pointer cleanly. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={t('column.menu.trigger', { name })}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (keepFocus.current) event.preventDefault();
            keepFocus.current = false;
          }}
        >
          {canEdit ? (
            <>
              <DropdownMenuItem
                onSelect={() => {
                  keepFocus.current = true;
                  onRename();
                }}
              >
                {t('column.menu.rename')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuLabel id={categoryLabel}>
                {t('column.menu.setCategory')}
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                aria-labelledby={categoryLabel}
                value={category}
                onValueChange={(value) => onSetCategory(value as ColumnCategory)}
              >
                {COLUMN_CATEGORIES.map((value) => (
                  <DropdownMenuRadioItem key={value} value={value}>
                    {t(`column.category.${value}`)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </>
          ) : null}
          {canEdit && canArchive ? <DropdownMenuSeparator /> : null}
          {canArchive ? (
            <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}>
              {t('column.menu.archive')}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog open={confirming} onOpenChange={(open) => !archiving && setConfirming(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('column.archiveConfirm.title', { name })}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('column.archiveConfirm.description')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={archiving}>
              {t('column.archiveConfirm.cancel')}
            </AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={archiving}
              onClick={() => void confirmArchive()}
            >
              {t('column.archiveConfirm.confirm')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
