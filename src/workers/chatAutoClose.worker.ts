import { failureCodeOf, failureOf } from '@helpers/failureOf.js';
import { markWorkerBeat, markWorkerStarted, markWorkerStopped } from '@redis/workerBeats.js';
import { asAutomation, writeSystemFailure } from '@db/systemLog.helper.js';

import { autoCloseSupportChats } from '../routes/api/chat/services/autoCloseChats.service.js';

// The chats of the support the customer gives no answer in: once a minute the system warns the
// customer that a chat closes soon and closes the ones whose wait ran out (chatAutoCloseMinutes of
// the settings of the shop), with the outcome no_reply

type WorkerLogger = {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

const CHAT_AUTO_CLOSE_INTERVAL_MS = 60_000;

let timer: NodeJS.Timeout | null = null;

let currentRun: Promise<void> | null = null;

async function sweep(log: WorkerLogger): Promise<void> {
  try {
    const done = await asAutomation('worker.chat_auto_close', () => autoCloseSupportChats(log));
    if (done.warned > 0 || done.closed > 0) log.info(done, 'chat auto close worker ran');
    await markWorkerBeat('chat_auto_close');
  } catch (err: unknown) {
    // a failure of the pass is logged and the next run tries again; the chats stay open
    log.error(failureOf(err), 'chat auto close worker failed');
    await writeSystemFailure(
      {
        entityType: 'task',
        entityId: null,
        action: 'TASK_RUN',
        event: 'worker.failed',
        changes: [{ field: 'run', old: null, new: 'chat_auto_close' }],
      },
      failureCodeOf(err),
      'worker.chat_auto_close',
    ).catch((logErr: unknown) =>
      log.error(failureOf(logErr), 'the failure was not written to the system log'),
    );
  }
}

export function startChatAutoCloseWorker(log: WorkerLogger): void {
  if (timer) return;
  markWorkerStarted('chat_auto_close');

  timer = setInterval(() => {
    if (currentRun) return;

    currentRun = sweep(log).finally(() => {
      currentRun = null;
    });
  }, CHAT_AUTO_CLOSE_INTERVAL_MS);

  // do not keep the node process alive only because of this interval
  timer.unref?.();
}

export async function stopChatAutoCloseWorker(): Promise<void> {
  markWorkerStopped('chat_auto_close');
  if (timer) {
    clearInterval(timer);
    timer = null;
  }

  await currentRun;
}
