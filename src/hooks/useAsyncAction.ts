import { useCallback, useState } from 'react';
import { toast } from 'sonner';

/**
 * Run a repository call, surfacing failures as a toast instead of an unhandled
 * rejection.
 *
 * Writes are local, so they are effectively instantaneous and the UI does not
 * need optimistic state — Dexie's live queries have already re-rendered by the
 * time the promise settles. What it *does* need is to not swallow validation
 * errors, which is this hook's real job.
 */
export function useAsyncAction(): {
  readonly pending: boolean;
  readonly run: (action: () => Promise<unknown>, onSuccess?: string) => Promise<boolean>;
} {
  const [pending, setPending] = useState(false);

  const run = useCallback(async (action: () => Promise<unknown>, onSuccess?: string) => {
    setPending(true);
    try {
      await action();
      if (onSuccess !== undefined) {
        toast.success(onSuccess);
      }
      return true;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Something went wrong. Please try again.';
      toast.error(message);
      return false;
    } finally {
      setPending(false);
    }
  }, []);

  return { pending, run };
}
