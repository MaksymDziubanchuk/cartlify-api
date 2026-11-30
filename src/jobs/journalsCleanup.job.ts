import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { failureCodeOf, failureOf } from '@helpers/failureOf.js';
import { writeSystemFailure, writeSystemRun } from '@db/systemLog.helper.js';

// The terms of the journals (docs/journals.md): each journal whose term is set loses its lines
// older than it, a transaction of its own as the system, so a failure of one does not keep the
// others from theirs. The money, the stock and the consents have no term. The run is one line of
// the system log with the counts; a journal that failed is a line of its own with its code. The log
// of the process names the counts only

export type JournalTerms = {
  admin: number | null;
  account: number | null;
  system: number | null;
  return: number | null;
  access: number | null;
  price: number | null;
};

const CLEANUPS: Record<keyof JournalTerms, string> = {
  admin: 'cleanup_admin_audit_log',
  account: 'cleanup_account_log',
  system: 'cleanup_system_log',
  return: 'cleanup_return_log',
  access: 'cleanup_person_access_log',
  price: 'cleanup_price_change_log',
};

type Log = {
  info: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

export type JournalsCleanupSummary = {
  removed: Partial<Record<keyof JournalTerms, number>>;
  failed: (keyof JournalTerms)[];
};

export async function cleanJournals(
  terms: JournalTerms,
  log: Log,
): Promise<JournalsCleanupSummary> {
  const summary: JournalsCleanupSummary = { removed: {}, failed: [] };

  for (const journal of Object.keys(CLEANUPS) as (keyof JournalTerms)[]) {
    const days = terms[journal];
    if (days === null) continue;

    try {
      summary.removed[journal] = await tx(async (db) => {
        await setAdminContext(db);
        const [row] = await db.$queryRawUnsafe<{ removed: number }[]>(
          `select cartlify.${CLEANUPS[journal]}($1::int) as removed`,
          days,
        );
        return row?.removed ?? 0;
      });
    } catch (err) {
      summary.failed.push(journal);
      log.error({ journal, ...failureOf(err) }, 'a journal was not cleaned');
      await writeSystemFailure(
        {
          entityType: 'task',
          entityId: null,
          action: 'TASK_RUN',
          event: 'task.failed',
          changes: [{ field: 'journal', old: null, new: journal }],
        },
        failureCodeOf(err),
        'job.journals_cleanup',
      ).catch((logErr: unknown) =>
        log.error(failureOf(logErr), 'the failure was not written to the system log'),
      );
    }
  }

  await writeSystemRun(
    'job.journals_cleanup',
    'task.run',
    Object.entries(summary.removed).map(([journal, removed]) => ({
      field: journal,
      old: null,
      new: removed,
    })),
  );
  log.info({ removed: summary.removed, failed: summary.failed }, 'the journals were cleaned');
  return summary;
}
