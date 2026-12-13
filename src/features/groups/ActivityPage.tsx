import { History } from 'lucide-react';
import { EmptyState } from '@/components/EmptyState';

/** Per-group activity feed; built in Phase 7 on top of the operation log. */
export function ActivityPage() {
  return (
    <section className="flex flex-col gap-5">
      <h1 className="text-2xl font-semibold tracking-tight">Activity</h1>
      <EmptyState
        icon={History}
        title="Nothing has happened yet"
        description="Once groups exist, every expense added, edited or settled shows up here."
      />
    </section>
  );
}
