import { AlertTriangle, Check, CloudOff, HardDrive, RefreshCw, UploadCloud } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useSync } from '@/sync/sync-context';
import type { SyncPhase } from '@/sync/engine';

/**
 * Sync indicator.
 *
 * The tone here is a deliberate product decision: **offline is not an error**.
 * In an app built so that a group can split a dinner bill in a basement
 * restaurant with no signal, a red warning every time the connection drops
 * would be telling the user that the thing working as designed is broken. So
 * offline reads as a calm, factual state, and the only genuinely alarming
 * styling is reserved for a queue that has stopped making progress — the one
 * case where the user's changes really are at risk of staying on this device.
 *
 * What it always answers, in a glance: is anything of mine not safely shared
 * yet, and how much.
 */

interface Appearance {
  readonly Icon: typeof Check;
  readonly label: string;
  readonly tone: string;
  readonly spin?: boolean;
}

function describe(
  phase: SyncPhase,
  pending: number,
  isConfigured: boolean,
  stuck: boolean,
): Appearance {
  const queued = pending === 1 ? '1 change' : `${String(pending)} changes`;

  if (!isConfigured || phase === 'disabled') {
    // Sync was never set up. This is a complete, working app — it just keeps
    // everything on this device — so it says so plainly rather than nagging.
    return {
      Icon: HardDrive,
      label: 'On this device',
      tone: 'border-border bg-secondary text-muted-foreground',
    };
  }

  if (stuck) {
    return {
      Icon: AlertTriangle,
      label: `${queued} stuck`,
      tone: 'border-transparent bg-destructive/15 text-destructive',
    };
  }

  switch (phase) {
    case 'offline':
      return {
        Icon: CloudOff,
        label: pending > 0 ? `Offline · ${queued}` : 'Offline',
        tone: 'bg-accent text-accent-foreground border-transparent',
      };
    case 'syncing':
      return {
        Icon: RefreshCw,
        label: 'Syncing',
        tone: 'border-border bg-secondary text-muted-foreground',
        spin: true,
      };
    case 'error':
      return {
        Icon: UploadCloud,
        label: pending > 0 ? `Retrying · ${queued}` : 'Retrying',
        tone: 'bg-accent text-accent-foreground border-transparent',
      };
    case 'synced':
      return pending > 0
        ? {
            Icon: UploadCloud,
            label: queued,
            tone: 'border-border bg-secondary text-muted-foreground',
          }
        : {
            Icon: Check,
            label: 'Synced',
            tone: 'border-border bg-secondary text-muted-foreground',
          };
  }
}

export function SyncStatusBadge() {
  const { status, syncNow, isConfigured } = useSync();
  const { Icon, label, tone, spin } = describe(
    status.phase,
    status.pending,
    isConfigured,
    status.stuck,
  );

  const interactive = isConfigured && status.phase !== 'syncing';

  return (
    <button
      type="button"
      // A status *and* a control. Pressing it retries immediately, which is
      // the one thing a user wants when the badge says something is waiting.
      onClick={interactive ? syncNow : undefined}
      disabled={!interactive}
      aria-live="polite"
      title={
        status.error ??
        (status.lastSyncedAt === null
          ? undefined
          : `Last synced ${new Date(status.lastSyncedAt).toLocaleTimeString('en-IN')}`)
      }
      className={cn(
        'flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
        'focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none',
        interactive && 'hover:bg-muted cursor-pointer',
        tone,
      )}
    >
      <Icon aria-hidden="true" className={cn('size-3.5', spin === true && 'animate-spin')} />
      {label}
    </button>
  );
}
