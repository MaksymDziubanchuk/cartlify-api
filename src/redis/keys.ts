export const redisKeys = {
  orderTimeoutZset: 'queue:orders:confirm-timeouts',
  orderTimeoutBaseZset: 'queue:orders:confirm-timeouts:base',
  orderPaymentSessionMap: 'queue:orders:payment-session-map',
  // when the app last closed the page of an order to open one at another provider; part of the
  // idempotency key of the next page, so a provider never gives a closed page back as open
  orderPaymentPageClosedAtMap: 'queue:orders:payment-page-closed-at',
  // the cases of alerts an admin or root put aside, a hash of each: <prefix><user id>
  adminAlertDismissalsPrefix: 'admin:alerts:dismissed:',
  // a chat the bot could not answer for a customer who may talk to an admin: the mark lets the
  // customer call an admin by the button; <prefix><thread id>
  chatAdminCallPrefix: 'chat:admin-call:',
  // held by the one pass of the newsletters that is running (src/jobs/newsletterPass.job.ts)
  newsletterPassLock: 'lock:newsletters:pass',
  // the last time a pass of the newsletters stopped on a problem of the whole stream, until a pass
  // goes through (src/routes/api/newsletters/services/helpers/sendingHalt.helper.ts)
  newsletterSendingHalt: 'newsletters:sending-halt',
  // the prices of the carriers of the delivery provider for a parcel to an address, five minutes:
  // <prefix><hash of the address, the box and the value>
  deliveryQuotePrefix: 'delivery:quote:',
  // when the delivery provider first failed to answer after its last answer (the alert
  // delivery_provider_down)
  deliveryProviderDownSince: 'delivery:provider-down-since',
  // when it last failed to answer: an hour with no call after it and the alert says nothing
  deliveryProviderDownLast: 'delivery:provider-down-last',
  // the tax (src/routes/api/admin/services/helpers/taxAlerts.helper.ts): the orders refused within
  // the limit of a parcel, a count a country a day (<prefix><country>:<yyyy-mm-dd>), counted while the
  // mark is there; what a person saw of a kind of alert that only informs, a hash of each (<prefix><user
  // id>). The sales a threshold stopped are kept in the database (shop_countries.salesStoppedAt)
  // a review of a payment the worker of the money read again lately (a day): <prefix><review id>
  paymentReviewReadPrefix: 'payments:review-read:',
  // when a worker of the server last ended its run, a key each: <prefix><name> (src/redis/workerBeats.ts)
  workerBeatPrefix: 'workers:beat:',
  // the failures of the automation by their time, a sorted set (src/redis/automationFailures.ts)
  automationFailures: 'automation:failures',
  // a signal of the automation written in the last hour, a key each: <prefix><hash of the source,
  // the code and what it is about> (writeAutomationSignal, src/db/systemLog.helper.ts)
  automationSignalPrefix: 'automation:signal:',
  // the mails about money that did not go, waiting for another try, a sorted set by the time of the
  // try, and their tries so far (src/redis/mailRetries.ts)
  mailRetries: 'mails:retry',
  // the tries of each, a key each with a term (<prefix><sha-256 of the mail>): the address a mail
  // carries is kept no longer than its tries
  mailRetryTriesPrefix: 'mails:retry:tries:',
  // the order the last run of the paid mails sent again ended with: the next run goes on after it
  // (sendOrderPaidEmail.helper.ts)
  paidMailCursor: 'mails:paid:cursor',
  // where the runs of the worker of the money that take a few rows a time ended (runCursor.ts): the
  // reviews of payments read again, the pickups to remind and the pickups to refuse
  paymentReviewCursor: 'payments:review-read:cursor',
  pickupRemindCursor: 'orders:pickup:remind-cursor',
  pickupRefuseCursor: 'orders:pickup:refuse-cursor',
  // the line of the money journal the last run of the fees ended with: the next run goes on after it
  // (moneyFees.service.ts)
  moneyFeeCursor: 'payments:fees:cursor',
  // the order the last run of the mails of the moves of the orders ended with: the next run goes on
  // after it (orderMoveMails.helper.ts)
  moveMailsCursor: 'orders:move-mails:cursor',
  taxParcelRefusalsPrefix: 'tax:parcel-refusals:',
  taxParcelRefusalsOn: 'tax:parcel-refusals:on',
  adminAlertSeenPrefix: 'admin:alerts:seen:',
  // a card of a person an admin or root saw today (the access log has its line): the call to the
  // database is spared until the end of the day
  personAccessSeenPrefix: 'person-access:seen:',
} as const;
