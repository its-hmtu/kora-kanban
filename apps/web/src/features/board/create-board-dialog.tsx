import { zodResolver } from '@hookform/resolvers/zod';
import { createBoardSchema, type CreateBoardInput } from '@kora/shared';
import { useNavigate } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { AuthField } from '@/features/auth/components/auth-field';
import { FormAlert } from '@/features/auth/components/form-alert';
import { SelectField } from '@/features/settings/native-select';
import { nameError, workspaceFailure } from '@/features/workspaces/form-errors';
import { useCreateBoard } from './api';

/** The schema's input side: visibility and template have defaults. */
type BoardFormValues = Partial<CreateBoardInput> & Pick<CreateBoardInput, 'name'>;

/** Dialog that creates a board in the workspace and opens it. `children` is the trigger button. */
export function CreateBoardDialog({ wid, children }: { wid: string; children: ReactNode }) {
  const { t } = useTranslation('board');
  const navigate = useNavigate();
  const create = useCreateBoard(wid);
  const [open, setOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<BoardFormValues, unknown, CreateBoardInput>({
    defaultValues: { name: '', visibility: 'PRIVATE', template: 'default' },
    resolver: zodResolver(createBoardSchema),
  });

  const onOpenChange = (next: boolean) => {
    if (create.isPending) return;
    setOpen(next);
    if (!next) {
      reset();
      setFormError(null);
    }
  };

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      const created = await create.mutateAsync(values);
      onOpenChange(false);
      // The board page route arrives with the board view; the path is fixed by the API contract.
      await navigate({ to: `/b/${created.id}` as string });
    } catch (err) {
      setFormError(workspaceFailure(err, t));
    }
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent>
        <form onSubmit={onSubmit} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>{t('create.title')}</DialogTitle>
            <DialogDescription>{t('create.description')}</DialogDescription>
          </DialogHeader>
          <FormAlert message={formError} />
          <AuthField
            label={t('create.name')}
            registration={register('name')}
            error={errors.name ? nameError(t, errors.name.type) : undefined}
          />
          <SelectField label={t('create.visibility')} {...register('visibility')}>
            <option value="PRIVATE">{t('visibility.PRIVATE')}</option>
            <option value="WORKSPACE">{t('visibility.WORKSPACE')}</option>
          </SelectField>
          <SelectField label={t('create.template')} {...register('template')}>
            <option value="default">{t('create.templates.default')}</option>
            <option value="blank">{t('create.templates.blank')}</option>
          </SelectField>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={create.isPending}
              onClick={() => onOpenChange(false)}
            >
              {t('create.cancel')}
            </Button>
            <Button type="submit" disabled={create.isPending}>
              {create.isPending ? t('create.submitting') : t('create.submit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
