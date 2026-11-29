import { createFileRoute } from '@tanstack/react-router';
import { InvitePage } from '@/features/workspaces/invite-page';

// Public and top-level (outside `_app` and `_auth`): visitors may be signed out.
export const Route = createFileRoute('/invite/$token')({
  component: InviteRoute,
});

function InviteRoute() {
  const { token } = Route.useParams();
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-sm">
        <InvitePage token={token} />
      </div>
    </main>
  );
}
