import { useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { db } from '@/db/db';
import { listExpenses, listSettlements, listSplitsForGroup } from '@/db/queries';
import { describeSize, downloadCsv, expensesToCsv, exportFilename } from '@/features/export/csv';

/**
 * Export this group's expenses as CSV.
 *
 * Reads the local database, not the server: the export is whatever this device
 * can see, which is the honest thing to give someone — and it works offline,
 * like everything else here.
 */
export function ExportButton({
  groupId,
  groupName,
  names,
}: {
  readonly groupId: string;
  readonly groupName: string;
  readonly names: ReadonlyMap<string, string>;
}) {
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const [expenses, splits, settlements] = await Promise.all([
        listExpenses(groupId, db),
        listSplitsForGroup(groupId, db),
        listSettlements(groupId, db),
      ]);

      const csv = expensesToCsv({ groupName, expenses, splits, settlements, names });
      const rows = expenses.length + settlements.length;
      if (rows === 0) {
        toast.info('Nothing to export yet', {
          description: 'Add an expense first.',
        });
        return;
      }

      downloadCsv(exportFilename(groupName), csv);
      toast.success('Export ready', {
        description: `${String(rows)} entries · ${describeSize(csv)}`,
      });
    } catch (error) {
      toast.error('Could not export', {
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button type="button" variant="outline" disabled={busy} onClick={() => void run()}>
      {busy ? (
        <Loader2 aria-hidden="true" className="size-4 animate-spin" />
      ) : (
        <Download aria-hidden="true" className="size-4" />
      )}
      Export CSV
    </Button>
  );
}
