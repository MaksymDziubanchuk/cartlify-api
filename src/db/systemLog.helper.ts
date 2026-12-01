import { AsyncLocalStorage } from 'node:async_hooks';
import type { Prisma } from '@prisma/client';

import { prisma } from '@db/client.js';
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
    | 'order'
    | 'payment'
    | 'tax_document'
    | 'newsletter_campaign'
    | 'newsletter_subscriber'
    | 'task'
    | 'chat'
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
}

// the line of a run of a task (what it did, counted), in a transaction of its own
export async function writeSystemRun(
  source: SystemSource,
  event: WrittenEvent<SystemEvent>,
  changes: AuditChange[],
): Promise<void> {
  await prisma.$transaction(async (db) => {
    await setAdminContext(db);
    await write(
      db,
      source,
      { entityType: 'task', entityId: null, action: 'TASK_RUN', event, changes },
      null,
    );
  });
}

// a failure of the automation bound to a thing or a run: the change did not happen, the line says
// why. Written in a transaction of its own, after the one of the change rolled back
export async function writeSystemFailure(
  line: SystemLine,
  code: string,
  source: SystemSource | null = currentAutomation(),
): Promise<void> {
  if (!source) return;

  await prisma.$transaction(async (db) => {
    await setAdminContext(db);
    await write(db, source, line, code.slice(0, 100));
  });
}

// a request from outside refused (a wrong signature, an event of nothing of the shop): counted on
// one line an hour for the source, the event and the code (log_system_rejection), in a transaction
// of its own
export async function writeSystemRejection(
  source: SystemSource,
  event: WrittenEvent<SystemEvent>,
  code: string,
): Promise<void> {
  await prisma.$transaction(async (db) => {
    await setAdminContext(db);
    await db.$executeRaw`
      select cartlify.log_system_rejection(${source}, 'other'::cartlify."AuditEntityType", ${event}, ${code.slice(0, 100)})
    `;
  });
}
