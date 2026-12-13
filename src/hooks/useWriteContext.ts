import { useEffect, useState } from 'react';
import { getWriteContext } from '@/db/session';
import type { WriteContext } from '@/db/write';

/**
 * The write context, once the database has bootstrapped.
 *
 * Returns `null` for the first tick or two while the local user row is
 * created. Screens render their skeletons in that window rather than blocking,
 * which keeps the shell interactive from the first paint.
 */
export function useWriteContext(): WriteContext | null {
  const [ctx, setCtx] = useState<WriteContext | null>(null);

  useEffect(() => {
    let active = true;
    void getWriteContext().then((value) => {
      if (active) {
        setCtx(value);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  return ctx;
}
