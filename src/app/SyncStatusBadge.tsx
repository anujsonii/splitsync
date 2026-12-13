import { useEffect, useState } from 'react';
import { CloudOff, Wifi } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Connectivity indicator.
 *
 * Phase 1 shows only online/offline from `navigator.onLine`. Phase 5 replaces
 * the label with real sync state (Syncing / Synced / N pending), driven by the
 * outbox length — the point being that "offline" is a normal, unalarming state
 * in this app, not an error.
 */
export function SyncStatusBadge() {
  const [online, setOnline] = useState(() => navigator.onLine);

  useEffect(() => {
    const update = () => {
      setOnline(navigator.onLine);
    };
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  const Icon = online ? Wifi : CloudOff;

  return (
    <span
      role="status"
      aria-live="polite"
      className={cn(
        'flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium',
        online
          ? 'border-border bg-secondary text-muted-foreground'
          : 'bg-accent text-accent-foreground border-transparent',
      )}
    >
      <Icon aria-hidden="true" className="size-3.5" />
      {online ? 'Online' : 'Offline'}
    </span>
  );
}
