import { zodResolver } from '@hookform/resolvers/zod';
import { createWorkspaceSchema, type CreateWorkspaceInput } from '@kora/shared';
import { Link, useNavigate } from '@tanstack/react-router';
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
import { useCreateWorkspace } from './api';
import { nameError, workspaceFailure } from './form-errors';
import { useMyWorkspaces } from './workspace-context';
import type { Me } from '@/lib/me';

/** Dialog that creates a workspace and opens it. `children` is the trigger button. */
export function CreateWorkspaceDialog({ children }: { children: ReactNode }) {
  const { t } = useTranslation('workspace');
  const navigate = useNavigate();
  const create = useCreateWorkspace();
  const [open, setOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<CreateWorkspaceInput>({
    defaultValues: { name: '' },
    resolver: zodResolver(createWorkspaceSchema),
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
      await navigate({ to: '/w/$workspaceSlug', params: { workspaceSlug: created.slug } });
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

/** Sidebar block: the current workspace, every workspace I belong to, and "Create workspace". */
export function WorkspaceSwitcher({ me, currentSlug }: { me: Me; currentSlug?: string }) {
  const { t } = useTranslation('workspace');
  const workspaces = useMyWorkspaces(me);
  const current = workspaces.find((w) => w.slug === currentSlug);
  return (
    <nav aria-label={t('switcher.label')} className="space-y-3">
      <div>
        <p className="text-xs uppercase tracking-wide">{t('switcher.current')}</p>
        <p data-testid="current-workspace" className="text-foreground font-medium">
          {current?.name ?? t('switcher.none')}
        </p>
      </div>
      <ul className="space-y-1">
        {workspaces.map((workspace) => (
          <li key={workspace.id}>
            <Link
              to="/w/$workspaceSlug"
              params={{ workspaceSlug: workspace.slug }}
              aria-current={workspace.slug === currentSlug ? 'page' : undefined}
              className="hover:bg-accent block rounded-md px-2 py-1 aria-[current=page]:font-medium aria-[current=page]:text-foreground"
            >
              {workspace.name}
            </Link>
          </li>
        ))}
      </ul>
      <CreateWorkspaceDialog>
        <Button variant="outline" size="sm" className="w-full">
          {t('switcher.create')}
        </Button>
      </CreateWorkspaceDialog>
    </nav>
  );
}
