import { failureCodeOf, failureOf } from '@helpers/failureOf.js';
import { markWorkerBeat, markWorkerStarted, markWorkerStopped } from '@redis/workerBeats.js';
import { asAutomation, writeSystemFailure } from '@db/systemLog.helper.js';

import { voidPendingParcels } from '../routes/api/orders/services/voidParcels.service.js';

// The parcels of the delivery provider that wait for their void (the order was cancelled before the
// carrier took them, or an admin voids them to make them again): once a minute the provider is asked
// to void the ones of a carrier that can, and the app closes them with their cost taken back. The
// others stay waiting; the alert parcels_void_pending tells the admin to cancel them in the
// dashboard of the carrier and confirm (POST /api/orders/{orderId}/shipments/{shipmentId}/void-confirmation)

type WorkerLogger = {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

const PARCEL_VOID_SWEEP_INTERVAL_MS = 60_000;

let timer: NodeJS.Timeout | null = null;

let currentRun: Promise<void> | null = null;

async function sweep(log: WorkerLogger): Promise<void> {
  try {
    const voided = await asAutomation('worker.parcel_void', () => voidPendingParcels(log));
    if (voided > 0) log.info({ voided }, 'parcel void worker voided parcels');
    await markWorkerBeat('parcel_void');
  } catch (err: unknown) {
    // a failure of the sweep is logged and the next run tries again; the parcels keep waiting
    log.error(failureOf(err), 'parcel void worker failed');
    await writeSystemFailure(
      {
        entityType: 'task',
        entityId: null,
        action: 'TASK_RUN',
        event: 'worker.failed',
        changes: [{ field: 'run', old: null, new: 'parcel_void' }],
      },
      failureCodeOf(err),
      'worker.parcel_void',
    ).catch((logErr: unknown) =>
      log.error(failureOf(logErr), 'the failure was not written to the system log'),
    );
  }
}

export function startParcelVoidWorker(log: WorkerLogger): void {
  if (timer) return;
  markWorkerStarted('parcel_void');

  timer = setInterval(() => {
    if (currentRun) return;

    currentRun = sweep(log).finally(() => {
      currentRun = null;
    });
  }, PARCEL_VOID_SWEEP_INTERVAL_MS);

  // do not keep the node process alive only because of this interval
  timer.unref?.();
}

export async function stopParcelVoidWorker(): Promise<void> {
  markWorkerStopped('parcel_void');
  if (timer) {
    clearInterval(timer);
    timer = null;
  }

  await currentRun;
}
