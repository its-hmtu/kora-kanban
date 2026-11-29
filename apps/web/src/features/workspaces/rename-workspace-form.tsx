import { zodResolver } from '@hookform/resolvers/zod';
import {
  hasWorkspacePermission,
  updateWorkspaceSchema,
  type UpdateWorkspaceInput,
  type WorkspaceSummary,
} from '@kora/shared';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { AuthField } from '@/features/auth/components/auth-field';
import { FormAlert } from '@/features/auth/components/form-alert';
import { useRenameWorkspace } from './api';
import { nameError, workspaceFailure } from './form-errors';

/** Rename for Owner/Admin; everyone else sees the name read-only with a hint. */
export function RenameWorkspaceForm({ workspace }: { workspace: WorkspaceSummary }) {
  const { t } = useTranslation('workspace');
  const rename = useRenameWorkspace(workspace.id);
  const canRename = hasWorkspacePermission(workspace.role, 'workspace.rename');
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<UpdateWorkspaceInput>({
    defaultValues: { name: workspace.name },
    resolver: zodResolver(updateWorkspaceSchema),
  });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      const saved = await rename.mutateAsync(values);
      reset({ name: saved.name });
      toast.success(t('settings.saved'));
    } catch (err) {
      setFormError(workspaceFailure(err, t));
    }
  });

  return (
    <section className="space-y-4" aria-labelledby="general-heading">
      <h2 id="general-heading" className="text-lg font-semibold">
        {t('settings.general')}
      </h2>
      <form onSubmit={onSubmit} noValidate className="space-y-4">
        <FormAlert message={formError} />
        <AuthField
          label={t('settings.name')}
          registration={{ ...register('name'), disabled: !canRename }}
          error={errors.name ? nameError(t, errors.name.type) : undefined}
        />
        {canRename ? (
          <Button type="submit" disabled={rename.isPending}>
            {rename.isPending ? t('settings.saving') : t('settings.save')}
          </Button>
        ) : (
          <p className="text-muted-foreground text-sm">{t('settings.readOnly')}</p>
        )}
      </form>
    </section>
  );
}
