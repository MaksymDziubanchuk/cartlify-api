import pino from 'pino';
import env from '@config/env.js';
import { loggerOptions } from '@config/logger.js';
import { prisma } from '@db/client.js';
import { failureOf } from '@helpers/failureOf.js';
import { cleanJournals } from './journalsCleanup.job.js';

// npm run journals:cleanup (after npm run build): one run of the terms of the journals, the terms of
// JOURNAL_*_KEEP_DAYS; the exit code 1 is a failure of a journal or of the run. The periodic tasks
// of the hosting run it once a day (docs/journals.md)
async function run(): Promise<number> {
  const log = pino(loggerOptions());
  try {
    const summary = await cleanJournals(
      {
        admin: env.JOURNAL_ADMIN_KEEP_DAYS,
        account: env.JOURNAL_ACCOUNT_KEEP_DAYS,
        system: env.JOURNAL_SYSTEM_KEEP_DAYS,
        return: env.JOURNAL_RETURN_KEEP_DAYS,
        access: env.JOURNAL_ACCESS_KEEP_DAYS,
        price: env.JOURNAL_PRICE_KEEP_DAYS,
      },
      log,
    );
    return summary.failed.length ? 1 : 0;
  } catch (err) {
    log.error(failureOf(err), 'the cleanup of the journals failed');
    return 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

process.exit(await run());
