import { failureCodeOf, failureOf } from '@helpers/failureOf.js';
import { asAutomation, writeSystemFailure } from '@db/systemLog.helper.js';
import { followDisputes } from '../routes/api/payments/services/followDisputes.service.js';
import { settleRefundsInTransit } from '../routes/api/payments/services/settleRefundsInTransit.service.js';
import { sendStatementsNotStarted } from '../routes/api/payments/services/helpers/statementsByThemselves.helper.js';

type WorkerLogger = {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

// how often to ask the provider about the refunds of the app that are still in transit
const MONEY_REFUND_SWEEP_INTERVAL_MS = 60_000;

let timer: NodeJS.Timeout | null = null;

// the run going on now, so a stop waits for it and two runs never overlap
let currentRun: Promise<void> | null = null;

async function sweep(log: WorkerLogger): Promise<void> {
  try {
    const { settled, followed, started } = await asAutomation('worker.money_refund', async () => ({
      settled: await settleRefundsInTransit(log),
      // the disputes whose step did not finish when their event came
      followed: await followDisputes(log),
      // the statements whose money goes by itself and whose transfer never started
      started: await sendStatementsNotStarted(log),
    }));

    // log only when something was done
    if (settled > 0 || followed > 0 || started > 0) {
      log.info({ settled, followed, started }, 'money refund worker settled refunds');
    }
  } catch (err: unknown) {
    // a failure of the sweep is logged and the next run tries again; the refunds stay in transit
    log.error(failureOf(err), 'money refund worker failed');
    await writeSystemFailure(
      {
        entityType: 'task',
        entityId: null,
        action: 'TASK_RUN',
        event: 'worker.failed',
        changes: [{ field: 'run', old: null, new: 'money_refund' }],
      },
      failureCodeOf(err),
      'worker.money_refund',
    ).catch((logErr: unknown) =>
      log.error(failureOf(logErr), 'the failure was not written to the system log'),
    );
  }
}

// asks the provider about the refunds of the app that stayed in transit (the transfers of the
// statements, the refunds of the late payments): no answer was got, or the provider had not decided;
// and follows the disputes whose step did not finish (the draft of the evidence, a cancel after a
// dispute lost, the money of a statement after a dispute ended); and starts the money of the
// statements that go by themselves whose transfer never started.
// Needs the database only, so it runs without redis
export function startMoneyRefundWorker(log: WorkerLogger): void {
  if (timer) return;

  timer = setInterval(() => {
    if (currentRun) return;

    currentRun = sweep(log).finally(() => {
      currentRun = null;
    });
  }, MONEY_REFUND_SWEEP_INTERVAL_MS);

  // do not keep the node process alive only because of this interval
  timer.unref?.();
}

// no new runs start, and the one going on ends first
export async function stopMoneyRefundWorker(): Promise<void> {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }

  await currentRun;
}
