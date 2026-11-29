import type { WorkspaceSummary } from '@kora/shared';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useDeleteWorkspace } from './api';
import { isConfirmMismatch, workspaceFailure } from './form-errors';

/** Owner-only danger zone: the workspace name must be typed before the delete button enables. */
export function DeleteWorkspace({ workspace }: { workspace: WorkspaceSummary }) {
  const { t } = useTranslation('workspace');
  const navigate = useNavigate();
  const del = useDeleteWorkspace(workspace.id);
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setError(null);
    try {
      await del.mutateAsync({ confirm: typed });
      await navigate({ to: '/' });
    } catch (err) {
      setError(isConfirmMismatch(err) ? t('settings.delete.mismatch') : workspaceFailure(err, t));
    }
  };

  return (
    <section className="space-y-4" aria-labelledby="delete-heading">
      <h2 id="delete-heading" className="text-lg font-semibold">
        {t('settings.delete.title')}
      </h2>
      <p className="text-muted-foreground text-sm">{t('settings.delete.description')}</p>
      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          if (del.isPending) return;
          setOpen(next);
          if (!next) {
            setTyped('');
            setError(null);
          }
        }}
      >
        <AlertDialogTrigger asChild>
          <Button variant="destructive">{t('settings.delete.button')}</Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('settings.delete.dialogTitle', { name: workspace.name })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t('settings.delete.description')}</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            <Label htmlFor="delete-confirm">{t('settings.delete.confirmLabel')}</Label>
            <Input
              id="delete-confirm"
              value={typed}
              autoComplete="off"
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
          {error ? (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={del.isPending}>
              {t('settings.delete.cancel')}
            </AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={del.isPending || typed !== workspace.name}
              onClick={() => void confirm()}
            >
              {del.isPending ? t('settings.delete.working') : t('settings.delete.confirm')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
