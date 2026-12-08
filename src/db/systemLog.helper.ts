import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { recordAutomationFailure } from '@redis/automationFailures.js';
import { getRedis, isRedisReady } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';
import type { Prisma } from '@prisma/client';

import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import type { AuditChange } from '@db/adminAudit.helper.js';
import type { SystemEvent, SystemSource, WrittenEvent } from '@config/journalEvents.js';

type Tx = Prisma.TransactionClient;

// The system log (db/05, log_system_action): what the automation of the app did by itself. The one
// who starts an action owns its line: a webhook, a worker or a task runs its work inside
// asAutomation, and the steps it takes write their lines with writeSystemLog in the transaction of
// the change. The same steps taken for a person write nothing here: the route of an admin writes the
// line of the admin log, a step of a statement of return is in its own journal (db/05,
// log_return_step), where the lines of both logs point; nothing is told twice

const automation = new AsyncLocalStorage<SystemSource>();

// the work of a webhook, a worker or a task: the lines its steps write name it
export const asAutomation = <T>(source: SystemSource, work: () => Promise<T>): Promise<T> =>
  automation.run(source, work);

export const currentAutomation = (): SystemSource | null => automation.getStore() ?? null;

export type SystemLine = {
  entityType:
    | 'user'
    | 'order'
    | 'payment'
    | 'tax_document'
    | 'newsletter_campaign'
    | 'newsletter_subscriber'
    | 'task'
    | 'chat'
    | 'shop_settings'
    | 'other';
  // null for a line about no one thing (a run of a task)
  entityId: number | null;
  action:
    | 'ORDER_STATUS_CHANGE'
    | 'ORDER_SHIPMENT_CHANGE'
    | 'PAYMENT_CHANGE'
    | 'RECEIPT_CHANGE'
    | 'NEWSLETTER_CAMPAIGN_CHANGE'
    | 'NEWSLETTER_SUBSCRIBER_CHANGE'
    | 'TASK_RUN'
    | 'CHAT_CLOSE'
    | 'SHOP_SETTINGS_CHANGE'
    | 'OTHER';
  event: WrittenEvent<SystemEvent>;
  // what changed, and why
  changes: AuditChange[];
};

const write = (db: Tx, source: SystemSource, line: SystemLine, failure: string | null) =>
  db.$executeRaw`
    select cartlify.log_system_action(
      ${source},
      ${line.entityType}::cartlify."AuditEntityType",
      ${line.entityId}::int,
      ${line.action}::cartlify."AuditAction",
      ${line.event},
      ${JSON.stringify(line.changes)}::jsonb,
      ${failure === null ? 'done' : 'failed'}::cartlify."SystemOutcome",
      ${failure}
    )
  `;

// a line of what the automation did, in the transaction of the change; the system context is the
// caller's (the policy lets only the system write). Outside of asAutomation it writes nothing: a
// person started the step
export async function writeSystemLog(
  db: Tx,
  line: SystemLine,
  failure: string | null = null,
): Promise<void> {
  const source = currentAutomation();
  if (!source) return;

  await write(db, source, line, failure === null ? null : failure.slice(0, 100));
  if (failure !== null && line.event.endsWith('.failed')) await recordAutomationFailure(line.event);
}

// the line of a run of a task (what it did, counted), in a transaction of its own
export async function writeSystemRun(
  source: SystemSource,
  event: WrittenEvent<SystemEvent>,
  changes: AuditChange[],
): Promise<void> {
  await tx(async (db) => {
    await setAdminContext(db);
    await write(
      db,
      source,
      { entityType: 'task', entityId: null, action: 'TASK_RUN', event, changes },
      null,
    );
  });
}

// a failure of the automation written in the transaction of the change that comes with it (a mark
// that nothing will do the thing any more, and the line that says so): both or neither. The alert
// counts it once the transaction is over
export async function writeSystemFailureIn(
  db: Tx,
  line: SystemLine,
  code: string,
  source: SystemSource,
): Promise<void> {
  await write(db, source, line, code.slice(0, 100));
}

// a failure of the automation bound to a thing or a run: the change did not happen, the line says
// why. Written in a transaction of its own, after the one of the change rolled back
export async function writeSystemFailure(
  line: SystemLine,
  code: string,
  source: SystemSource | null = currentAutomation(),
): Promise<void> {
  if (!source) return;

  await tx(async (db) => {
    await setAdminContext(db);
    await write(db, source, line, code.slice(0, 100));
  });
  // a run of a task or a worker, or a webhook, that failed: the alert automation_failed counts it
  if (line.event.endsWith('.failed')) await recordAutomationFailure(line.event);
}

// Something the automation met that a person has to look at, though the work itself went on (the
// payment provider refuses the key of the shop, a dispute is in a state the app does not know, a
// payment came in another currency): a failure of the webhook or of the worker that met it, which
// the alert automation_failed counts. The cause stays while nobody acts (the worker meets it each
// run, a minute apart): the same signal of the same source, about the same thing, is one line an
// hour (a mark in Redis; without Redis each is written). Outside of asAutomation it writes nothing
const SIGNAL_EVERY_MS = 60 * 60_000;

export async function writeAutomationSignal(
  line: Pick<SystemLine, 'entityType' | 'entityId' | 'action' | 'changes'>,
  code: string,
): Promise<void> {
  const source = currentAutomation();
  if (!source) return;

  if (isRedisReady()) {
    const key =
      redisKeys.automationSignalPrefix +
      createHash('sha256')
        .update(JSON.stringify([source, code, line.entityType, line.entityId, line.changes]))
        .digest('hex');
    const first = await (
      await getRedis()
    )
      .set(key, '1', { NX: true, PX: SIGNAL_EVERY_MS })
      .catch(() => 'OK');
    if (first !== 'OK') return;
    try {
      await writeSystemFailure(
        { ...line, event: source.endsWith('.webhook') ? 'webhook.failed' : 'worker.failed' },
        code,
        source,
      );
    } catch (err) {
      // the line was not written: the hour is not marked, the next time writes it
      await (await getRedis()).del(key).catch(() => undefined);
      throw err;
    }
    return;
  }

  await writeSystemFailure(
    { ...line, event: source.endsWith('.webhook') ? 'webhook.failed' : 'worker.failed' },
    code,
    source,
  );
}

// a request from outside refused (a wrong signature, an event of nothing of the shop): counted on
// one line an hour for the source, the event and the code (log_system_rejection), in a transaction
// of its own
export async function writeSystemRejection(
  source: SystemSource,
  event: WrittenEvent<SystemEvent>,
  code: string,
): Promise<void> {
  await tx(async (db) => {
    await setAdminContext(db);
    await db.$executeRaw`
      select cartlify.log_system_rejection(${source}, 'other'::cartlify."AuditEntityType", ${event}, ${code.slice(0, 100)})
    `;
  });
}
