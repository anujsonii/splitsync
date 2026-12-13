import { UserRound } from 'lucide-react';
import { EmptyState } from '@/components/EmptyState';

/** Sign-in, UPI ID and theme settings; built in Phases 4 and 7. */
export function AccountPage() {
  return (
    <section className="flex flex-col gap-5">
      <h1 className="text-2xl font-semibold tracking-tight">Account</h1>
      <EmptyState
        icon={UserRound}
        title="Not signed in"
        description="Magic-link and Google sign-in arrive in Phase 4. Until then everything stays on this device."
      />
    </section>
  );
}
