import type { Prisma } from '@prisma/client';

import { writeAdminAuditLog, type AuditChange } from '@db/adminAudit.helper.js';
import { currentAutomation } from '@db/systemLog.helper.js';

import type { AuditEvent, ReturnLogEvent, WrittenEvent } from '@config/journalEvents.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

type Tx = Prisma.TransactionClient;

// The journal of the statements of return (db/05, log_return_step) is written by the functions of
// the database, a line for each step of a statement. The app says whom the system works for, and
// names the lines of an action in the line of the admin or the system log that says who did it:
// nothing of a step is told twice

// the person a step in the context of the system is for: their role USER is the buyer of the order
export type WorksFor = { id: UserId; role: Role };

// In the context of the system (after setAdminContext, which forgets it): the steps of this
// transaction name the person it is for as their author. The buyer is there as the buyer, whatever
// the role of the account. A record only, it gives no right. Nothing inside asAutomation: what a
// webhook, a worker or a task does is its own
export async function setWorksFor(db: Tx, person: WorksFor | undefined): Promise<void> {
  if (!person || currentAutomation()) return;

  await db.$executeRaw`
    select set_config('cartlify.works_for', ${String(person.id)}, true),
           set_config('cartlify.works_for_buyer', ${person.role === 'USER' ? 'true' : ''}, true)
  `;
}

// a line of the journal of the statements this transaction wrote
export type ReturnStep = { id: number; returnId: number; event: ReturnLogEvent };

// The lines the action just done wrote, in their order, taken from the transaction once: the next
// call gives the lines of the next action
export async function takeReturnSteps(db: Tx): Promise<ReturnStep[]> {
  const [row] = await db.$queryRaw<{ steps: string | null }[]>`
    with kept as materialized (
      select current_setting('cartlify.return_steps', true) as steps
    )
    select kept.steps, set_config('cartlify.return_steps', '', true) as emptied from kept
  `;

  return row?.steps ? (JSON.parse(row.steps) as ReturnStep[]) : [];
}

// the lines of an action as the line of the admin or the system log names them; nothing for none
export const returnLogIds = (steps: ReturnStep[]): AuditChange[] =>
  steps.length ? [{ field: 'returnLogIds', old: null, new: steps.map((step) => step.id) }] : [];

// The line of the admin log of what an admin or root did with a statement: the order, the statement
// and the lines of its steps (the ones of the action just done, unless given). Everything else of
// the action is in those lines and in the lines of the money and the stock journals they name
export async function writeReturnAuditLog(
  db: Tx,
  args: {
    actorId: UserId;
    actorRole: string;
    orderId: number;
    returnId: number;
    event: Extract<WrittenEvent<AuditEvent>, `return.${string}`>;
    steps?: ReturnStep[];
  },
): Promise<void> {
  const steps = args.steps ?? (await takeReturnSteps(db));

  await writeAdminAuditLog(db, {
    actorId: args.actorId,
    actorRole: args.actorRole,
    entityType: 'order',
    entityId: args.orderId,
    action: 'OTHER',
    event: args.event,
    changes: [{ field: 'returnId', old: null, new: args.returnId }, ...returnLogIds(steps)],
  });
}
