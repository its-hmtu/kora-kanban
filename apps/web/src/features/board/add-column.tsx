import { COLUMN_NAME_MAX, createColumnSchema } from '@kora/shared';
import { Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useCreateColumn } from './api';
import { boardFailure } from './errors';

/**
 * "Add column" at the end of the column row: an inline name field where Enter adds the column
 * after the last one and keeps the field open for the next, and Escape closes it.
 */
export function AddColumn({ boardId }: { boardId: string }) {
  const { t } = useTranslation('board');
  const create = useCreateColumn(boardId);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Return the focus to the opener when the field closes. */
  const refocus = useRef(false);

  const close = () => {
    setOpen(false);
    setName('');
    setError(null);
    refocus.current = true;
  };

  const submit = async () => {
    if (create.isPending) return;
    const parsed = createColumnSchema.shape.name.safeParse(name);
    if (!parsed.success) {
      const tooLong = parsed.error.issues.some((issue) => issue.code === 'too_big');
      setError(
        tooLong
          ? t('column.errors.nameTooLong', { max: COLUMN_NAME_MAX })
          : t('column.errors.nameRequired'),
      );
      return;
    }
    setError(null);
    try {
      await create.mutateAsync({ name: parsed.data });
      setName('');
      inputRef.current?.focus();
    } catch (err) {
      setError(boardFailure(err, t));
    }
  };

  if (!open) {
    return (
      <Button
        ref={(node) => {
          if (node && refocus.current) {
            refocus.current = false;
            node.focus();
          }
        }}
        variant="ghost"
        size="sm"
        className="text-muted-foreground w-72 shrink-0 justify-start"
        onClick={() => setOpen(true)}
      >
        <Plus />
        {t('view.addColumn.open')}
      </Button>
    );
  }
  return (
    <form
      className="bg-muted/60 w-72 shrink-0 space-y-2 rounded-lg p-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Input
        ref={inputRef}
        autoFocus
        aria-label={t('view.addColumn.label')}
        placeholder={t('view.addColumn.label')}
        value={name}
        onChange={(event) => setName(event.target.value)}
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
          {t('view.addColumn.submit')}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={close}>
          {t('view.addColumn.cancel')}
        </Button>
      </div>
    </form>
  );
}
