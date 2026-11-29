import type { ArchivedCardDto, ArchivedColumnDto } from '@kora/shared';
import { useState, type ReactNode } from 'react';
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
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { FormAlert } from '@/features/auth/components/form-alert';
import type { BoardAbilities } from './abilities';
import { useArchiveItems, useDeleteCard, useRestoreCard, useRestoreColumn } from './api';
import { boardFailure } from './errors';

interface ArchiveSheetProps {
  boardId: string;
  abilities: BoardAbilities;
  /** The trigger button. */
  children: ReactNode;
}

/**
 * The archive: archived columns and cards, viewable by every board role, restorable by those who
 * may archive them, and permanently deletable (cards, after a confirmation) by those who may
 * delete them. On an archived board it is read-only (the abilities say so).
 */
export function ArchiveSheet({ boardId, abilities, children }: ArchiveSheetProps) {
  const { t } = useTranslation('board');
  const [open, setOpen] = useState(false);
  const items = useArchiveItems(boardId, open);
  const restoreColumn = useRestoreColumn(boardId);
  const restoreCard = useRestoreCard(boardId);
  const deleteCard = useDeleteCard(boardId);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ArchivedCardDto | null>(null);

  const run = async (action: Promise<unknown>) => {
    setError(null);
    try {
      await action;
    } catch (err) {
      setError(boardFailure(err, t));
    }
  };
  const confirmDelete = async () => {
    if (!deleting) return;
    await run(deleteCard.mutateAsync(deleting.id));
    setDeleting(null);
  };

  const columns = items.data?.columns ?? [];
  const cards = items.data?.cards ?? [];
  const archivedColumnIds = new Set(columns.map((c) => c.id));
  const busy = restoreColumn.isPending || restoreCard.isPending || deleteCard.isPending;

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setError(null);
      }}
    >
      <SheetTrigger asChild>{children}</SheetTrigger>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t('archive.title')}</SheetTitle>
          <SheetDescription>{t('archive.description')}</SheetDescription>
        </SheetHeader>
        <div className="space-y-6 px-4 pb-4">
          <FormAlert message={error} />
          {items.isPending ? (
            <p className="text-muted-foreground text-sm">{t('archive.loading')}</p>
          ) : items.isError ? (
            <div className="space-y-2">
              <p role="alert" className="text-destructive text-sm">
                {t('archive.loadFailed')}
              </p>
              <Button variant="outline" size="sm" onClick={() => void items.refetch()}>
                {t('view.retry')}
              </Button>
            </div>
          ) : columns.length === 0 && cards.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t('archive.empty')}</p>
          ) : (
            <>
              <ItemList heading={t('archive.columns')} empty={columns.length === 0}>
                {columns.map((column: ArchivedColumnDto) => (
                  <Item
                    key={column.id}
                    testId={`archived-column-${column.id}`}
                    title={column.name}
                    detail={t('archive.archivedOn', { date: new Date(column.archivedAt) })}
                  >
                    {abilities.archiveColumns ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        aria-label={t('archive.restoreColumn', { name: column.name })}
                        onClick={() => void run(restoreColumn.mutateAsync(column.id))}
                      >
                        {t('archive.restore')}
                      </Button>
                    ) : null}
                  </Item>
                ))}
              </ItemList>
              <ItemList heading={t('archive.cards')} empty={cards.length === 0}>
                {cards.map((card) => {
                  const inArchivedColumn =
                    card.columnId !== null && archivedColumnIds.has(card.columnId);
                  return (
                    <Item
                      key={card.id}
                      testId={`archived-card-${card.id}`}
                      title={card.title}
                      detail={`${t('card.number', { number: card.number })} · ${t('archive.archivedOn', { date: new Date(card.archivedAt) })}`}
                      note={inArchivedColumn ? t('archive.restoreWithColumn') : undefined}
                    >
                      {abilities.archiveCards && !inArchivedColumn ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          aria-label={t('archive.restoreCard', { title: card.title })}
                          onClick={() => void run(restoreCard.mutateAsync(card.id))}
                        >
                          {t('archive.restore')}
                        </Button>
                      ) : null}
                      {abilities.deleteCards ? (
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={busy}
                          aria-label={t('archive.deleteCard', { title: card.title })}
                          onClick={() => setDeleting(card)}
                        >
                          {t('archive.delete')}
                        </Button>
                      ) : null}
                    </Item>
                  );
                })}
              </ItemList>
            </>
          )}
        </div>
      </SheetContent>
      <AlertDialog open={!!deleting} onOpenChange={(next) => !next && !busy && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('archive.deleteConfirm.title', { title: deleting?.title ?? '' })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('archive.deleteConfirm.description')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>
              {t('archive.deleteConfirm.cancel')}
            </AlertDialogCancel>
            <Button variant="destructive" disabled={busy} onClick={() => void confirmDelete()}>
              {t('archive.deleteConfirm.confirm')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Sheet>
  );
}

function ItemList({
  heading,
  empty,
  children,
}: {
  heading: string;
  empty: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation('board');
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">{heading}</h3>
      {empty ? (
        <p className="text-muted-foreground text-sm">{t('archive.none')}</p>
      ) : (
        <ul className="space-y-2">{children}</ul>
      )}
    </section>
  );
}

function Item({
  testId,
  title,
  detail,
  note,
  children,
}: {
  testId: string;
  title: string;
  detail: string;
  note?: string;
  children: ReactNode;
}) {
  return (
    <li data-testid={testId} className="flex items-center gap-2 rounded-md border p-2 text-sm">
      <div className="min-w-0 flex-1">
        <p className="font-medium break-words">{title}</p>
        <p className="text-muted-foreground text-xs">{detail}</p>
        {note ? <p className="text-muted-foreground text-xs">{note}</p> : null}
      </div>
      {children}
    </li>
  );
}
