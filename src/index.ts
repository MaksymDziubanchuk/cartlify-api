import { app } from './app.js';
import env from '@config/env.js';
import { loadShopCountries } from '@config/shopCountries.js';
import { loadShopSettings, shopSettings } from '@config/shopSettings.js';
import { connectRedis, closeRedis } from '@redis/client.js';
import { startOrderTimeoutWorker, stopOrderTimeoutWorker } from './workers/orderTimeout.worker.js';
import { startMoneyRefundWorker, stopMoneyRefundWorker } from './workers/moneyRefund.worker.js';
import { startParcelVoidWorker, stopParcelVoidWorker } from './workers/parcelVoid.worker.js';
import { startReceiptsWorker, stopReceiptsWorker } from './workers/receipts.worker.js';
import {
  startChatAutoCloseWorker,
  stopChatAutoCloseWorker,
} from './workers/chatAutoClose.worker.js';
import { aiProvider } from '@providers/ai/index.js';
import { fileStorage } from '@providers/files/index.js';
import { receiptProvider } from '@providers/receipts/index.js';
import { clearWorkerBeat } from '@redis/workerBeats.js';
import { startupWarnings } from '@config/startupWarnings.js';
import { createShutdown } from '@helpers/shutdown.js';

// pick protocol for log url
const protocol = env.NODE_ENV === 'production' ? 'https' : 'http';

// how long startup waits for redis before continuing without it
const REDIS_STARTUP_WAIT_MS = 5000;

// how long the shutdown may take before the process exits anyway
const SHUTDOWN_DEADLINE_MS = 10_000;

// initialize external dependencies and start background workers before app listen
async function bootstrap() {
  // the data of the shop (delivery, brand, reservation, moderation, withdrawal, languages, the
  // seller): fills in the defaults of the fields root left empty, then keeps the current version
  // in memory (@config/shopSettings.js); every route that used to read env for these reads it
  await loadShopSettings();
  // the countries the shop sells to with the rule of their tax, and the tax groups
  // (@config/shopCountries.js)
  await loadShopCountries();

  // settings that switch a feature off; production does not start without some of them
  for (const warning of startupWarnings({
    ai: { label: aiProvider.label, configured: aiProvider.isConfigured() },
    reviewCheckEnabled: shopSettings().reviewCheckEnabled,
  })) {
    app.log.warn(warning);
  }

  // wait for redis only for a limited time, the client keeps reconnecting in the background
  const redisReady = await Promise.race([
    connectRedis(app.log).then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), REDIS_STARTUP_WAIT_MS);
    }),
  ]);

  if (redisReady) {
    app.log.info('redis connected');
  } else {
    app.log.warn('redis is unavailable, redis-dependent features are disabled until it connects');
  }

  // worker skips redis jobs while redis is down, the db sweep runs either way
  startOrderTimeoutWorker(app.log);
  app.log.info('order timeout worker started');

  // the transfers of money back that stayed pending are asked about, with the database only
  startMoneyRefundWorker(app.log);
  app.log.info('money refund worker started');

  // the parcels of the delivery provider that wait for their void are voided at the provider
  startParcelVoidWorker(app.log);
  app.log.info('parcel void worker started');

  // the chats of the support the customer gives no answer in are warned of and closed
  startChatAutoCloseWorker(app.log);
  app.log.info('chat auto close worker started');

  // the fiscal receipts that wait are sent to the provider of the receipts, when it makes them
  if (receiptProvider.makesReceipts()) {
    startReceiptsWorker(app.log);
    app.log.info('receipts worker started');
  } else {
    // no worker of the receipts runs: the mark of an old one would name it stalled for ever
    await clearWorkerBeat('receipts');
  }

  // what the file storage draws the avatars of letters with; the start does not wait for it, a
  // failure goes to the log and the next start tries again
  void fileStorage.prepareLetterAvatars(app.log);

  // start http server
  await app.listen({ port: env.PORT, host: env.HOST });

  // log server address after successful startup
  app.log.info(`Server is running on: ${protocol}://${env.HOST}:${env.PORT}`);
}

// exit on startup failure
bootstrap().catch((error: unknown) => {
  app.log.error(error);
  process.exit(1);
});

// handle shutdown signals
const shutdown = createShutdown({
  steps: [
    // stop background jobs first so they do not start new work during shutdown
    () => stopOrderTimeoutWorker(),
    () => stopMoneyRefundWorker(),
    () => stopParcelVoidWorker(),
    () => stopReceiptsWorker(),
    () => stopChatAutoCloseWorker(),
    // stop accepting requests and wait for active ones to finish
    async () => {
      await app.close();
    },
    // close redis after the app and workers are already stopped
    () => closeRedis(),
    // flush logs before exit
    () => {
      if (typeof (app.log as any).flush === 'function') (app.log as any).flush();
    },
  ],
  deadlineMs: SHUTDOWN_DEADLINE_MS,
  log: app.log,
  exit: (code) => process.exit(code),
});

['SIGINT', 'SIGTERM'].forEach((sig) => {
  process.on(sig, () => void shutdown(sig));
});
