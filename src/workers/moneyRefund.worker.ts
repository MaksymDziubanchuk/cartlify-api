import { failureCodeOf, failureOf } from '@helpers/failureOf.js';
import { markWorkerBeat, markWorkerStarted, markWorkerStopped } from '@redis/workerBeats.js';
import { followAlertMails } from '@routes/api/admin/services/alertMails.service.js';
import { followPickups } from '@routes/api/orders/services/pickups.service.js';
import { sendOwedMoveMails } from '@routes/api/orders/services/helpers/orderMoveMails.helper.js';
import { retryMoneyMails } from '@routes/api/payments/services/helpers/moneyMailRetries.helper.js';
import { resendOrderPaidMails } from '@routes/api/payments/services/helpers/sendOrderPaidEmail.helper.js';
import { followPaymentReviews } from '@routes/api/payments/services/paymentChecks.service.js';
import { followMoneyFees } from '@routes/api/payments/services/moneyFees.service.js';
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

// the steps of a run, in their order. Each runs by itself: one that fails is logged with a line of
// the system log that names it, and the steps after it still run - above all the mails of the
// alerts, the last one, which tell an admin that a step keeps failing
const STEPS: [name: string, run: (log: WorkerLogger) => Promise<unknown>][] = [
  ['refunds_in_transit', (log) => settleRefundsInTransit(log)],
  // the disputes whose step did not finish when their event came
  ['disputes', (log) => followDisputes(log)],
  // the statements whose money goes by itself and whose transfer never started
  ['statements', (log) => sendStatementsNotStarted(log)],
  // the reviews of payments whose close never came
  ['payment_reviews', (log) => followPaymentReviews(log)],
  // the mails of payments that could not go
  ['paid_mails', (log) => resendOrderPaidMails(log)],
  // the mails about money and of the statements that did not go, whose time to try again came
  ['mail_retries', (log) => retryMoneyMails(log)],
  // the pickups nobody collects: the reminder, then the refusal of the system
  ['pickups', (log) => followPickups(log)],
  // the fees the provider took, once it settled them
  ['fees', (log) => followMoneyFees(log)],
  // the mails of the moves of the orders by their parcels no request sent
  ['order_move_mails', (log) => sendOwedMoveMails(log)],
  // the mails of the alerts of the admins and root
  ['alert_mails', (log) => followAlertMails(log)],
];

const didSomething = (value: unknown): boolean =>
  typeof value === 'number'
    ? value > 0
    : value !== null && typeof value === 'object' && Object.values(value).some(didSomething);

async function sweep(log: WorkerLogger): Promise<void> {
  const done: Record<string, unknown> = {};

  await asAutomation('worker.money_refund', async () => {
    for (const [name, run] of STEPS) {
      try {
        done[name] = await run(log);
      } catch (err: unknown) {
        // the next run tries the step again; what it follows stays as it is
        log.error({ ...failureOf(err), step: name }, 'money refund worker failed');
        await writeSystemFailure(
          {
            entityType: 'task',
            entityId: null,
            action: 'TASK_RUN',
            event: 'worker.failed',
            changes: [
              { field: 'run', old: null, new: 'money_refund' },
              { field: 'step', old: null, new: name },
            ],
          },
          failureCodeOf(err),
          'worker.money_refund',
        ).catch((logErr: unknown) =>
          log.error(failureOf(logErr), 'the failure was not written to the system log'),
        );
      }
    }
  });

  // log only when something was done
  if (Object.values(done).some(didSomething)) {
    log.info(done, 'money refund worker settled refunds');
  }
  // the run ended, with or without a step that failed: the worker lives
  await markWorkerBeat('money_refund');
}

// asks the provider about the refunds of the app that stayed in transit (the transfers of the
// statements, the refunds of the late payments): no answer was got, or the provider had not decided;
// and follows the disputes whose step did not finish (the draft of the evidence, a cancel after a
// dispute lost, the money of a statement after a dispute ended); and starts the money of the
// statements that go by themselves whose transfer never started.
// Needs the database only, so it runs without redis
export function startMoneyRefundWorker(log: WorkerLogger): void {
  if (timer) return;
  markWorkerStarted('money_refund');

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
  markWorkerStopped('money_refund');
  if (timer) {
    clearInterval(timer);
    timer = null;
  }

  await currentRun;
}
