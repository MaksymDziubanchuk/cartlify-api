import pino from 'pino';
import env from '@config/env.js';
import { loggerOptions } from '@config/logger.js';
import { prisma } from '@db/client.js';
import { failureOf } from '@helpers/failureOf.js';
import { closeRedis, connectRedis } from '@redis/client.js';
import { flushAutomationFailures } from '@redis/automationFailures.js';
import { cleanJournals, type JournalTerms } from './journalsCleanup.job.js';

// how long to wait for redis, where the alert automation_failed counts a failure of the run
const REDIS_WAIT_MS = 5000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Log = Parameters<typeof cleanJournals>[1];

// one run of the terms of the journals in a process of its own: the exit code (1: a failure of a
// journal or of the run). The cleanup needs no redis; a failure of it is counted there for the alert
// automation_failed (what waits in the memory of the process would go with it), so the run reaches
// redis first and, at its end, writes there what waited (fable-recheck4, 19)
export async function runJournalsCleanup(terms: JournalTerms, log: Log): Promise<number> {
  try {
    await Promise.race([connectRedis(log).catch(() => undefined), sleep(REDIS_WAIT_MS)]);
    const summary = await cleanJournals(terms, log);
    return summary.failed.length ? 1 : 0;
  } catch (err) {
    log.error(failureOf(err), 'the cleanup of the journals failed');
    return 1;
  } finally {
    if (!(await flushAutomationFailures())) {
      await Promise.race([connectRedis(log).catch(() => undefined), sleep(REDIS_WAIT_MS)]);
      if (!(await flushAutomationFailures())) {
        log.error(
          {},
          'the failures of the run are not counted for the alerts: redis is unavailable',
        );
      }
    }
    await closeRedis().catch(() => undefined);
  }
}

// npm run journals:cleanup (after npm run build): one run of the terms of the journals, the terms of
// JOURNAL_*_KEEP_DAYS; the exit code 1 is a failure of a journal or of the run. The periodic tasks
// of the hosting run it once a day (docs/journals.md). Imported by a test, it only gives the run
if (process.argv[1]?.endsWith('journalsCleanup.js')) {
  const code = await runJournalsCleanup(
    {
      admin: env.JOURNAL_ADMIN_KEEP_DAYS,
      account: env.JOURNAL_ACCOUNT_KEEP_DAYS,
      system: env.JOURNAL_SYSTEM_KEEP_DAYS,
      return: env.JOURNAL_RETURN_KEEP_DAYS,
      access: env.JOURNAL_ACCESS_KEEP_DAYS,
      price: env.JOURNAL_PRICE_KEEP_DAYS,
    },
    pino(loggerOptions()),
  );
  await prisma.$disconnect().catch(() => undefined);
  process.exit(code);
}
