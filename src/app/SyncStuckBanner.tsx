import { AlertTriangle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useSync } from '@/sync/sync-context';

/**
 * Why the queue stopped.
 *
 * The badge can say *that* something is stuck in two words, but not *why*,
 * and the reason was reachable only by hovering it — which is no reason at
 * all on a phone, where this app is meant to be used. A queue that has given
 * up is the one sync state the person may be able to do something about, and
 * the one where silence is frightening: their records are on the device and
 * they have no way to tell whether that is temporary.
 *
 * So when, and only when, the queue is genuinely stuck, the reason is on the
 * page. Everything else stays in the badge.
 */
export function SyncStuckBanner() {
  const { status, syncNow } = useSync();

  if (!status.stuck) {
    return null;
  }

  const count = status.pending === 1 ? '1 change is' : `${String(status.pending)} changes are`;

  return (
    <div
      role="status"
      className="border-destructive/30 bg-destructive/10 mb-4 flex flex-col gap-3 rounded-lg border p-3 text-sm"
    >
      <div className="flex gap-2">
        <AlertTriangle aria-hidden="true" className="text-destructive mt-0.5 size-4 shrink-0" />
        <div className="min-w-0">
          <p className="font-medium">{count} saved here but not synced</p>
          <p className="text-muted-foreground mt-1">
            Nothing is lost — it is all on this device. The server keeps refusing it:
          </p>
          {/* The raw message, unedited. A paraphrase would be a guess, and this
              is the one string that lets someone report the problem usefully. */}
          <p className="text-muted-foreground mt-1 font-mono text-xs break-words">
            {status.error ?? 'no reason given'}
          </p>
        </div>
      </div>
      <Button type="button" variant="outline" size="sm" className="self-start" onClick={syncNow}>
        <RefreshCw aria-hidden="true" className="size-3.5" />
        Try again
      </Button>
    </div>
  );
}
