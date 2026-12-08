import { expect } from '@jest/globals';

import { asAdmin, type DbSession } from './db.js';

// The journal of the statements (return_log) as the tests read it: the lines of a statement, oldest
// first, with the fields of a line by their names

export type ReturnStep = {
  id: number;
  returnId: number;
  event: string;
  actorId: number | null;
  actorRole: string | null;
  ip: string | null;
  userAgent: string | null;
  // { field: new }, or { field: [old, new] } when the line says what it was
  said: Record<string, unknown>;
};

type Change = { field: string; old?: unknown; new: unknown };

export const saidOf = (meta: unknown): Record<string, unknown> =>
  Object.fromEntries(
    (meta as Change[]).map((change) => [
      change.field,
      (change.old ?? null) === null ? change.new : [change.old, change.new],
    ]),
  );

const toStep = ({ meta, ...line }: Omit<ReturnStep, 'said'> & { meta: unknown }): ReturnStep => ({
  ...line,
  said: saidOf(meta),
});

// in a session of a database test; the context is the system's afterwards
export async function stepsIn(db: Pick<DbSession, 'as' | 'rows'>, returnId: number) {
  await db.as({ role: 'ADMIN' });
  const lines = await db.rows<Omit<ReturnStep, 'said'> & { meta: unknown }>(
    `select id, "returnId", event, "actorId", "actorRole"::text as "actorRole", ip, "userAgent", meta
     from cartlify.return_log where "returnId" = $1 order by id`,
    returnId,
  );
  return lines.map(toStep);
}

// the lines the app committed
export const stepsOf = async (returnId: number): Promise<ReturnStep[]> => {
  const lines = await asAdmin((tx) =>
    tx.returnLog.findMany({
      where: { returnId },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        returnId: true,
        event: true,
        actorId: true,
        actorRole: true,
        ip: true,
        userAgent: true,
        meta: true,
      },
    }),
  );
  return lines.map(toStep);
};

export const eventsOf = (steps: ReturnStep[]) => steps.map((step) => step.event);

// what the one line of an event says
export function stepOf(steps: ReturnStep[], event: string): ReturnStep {
  const found = steps.filter((step) => step.event === event);
  if (found.length !== 1) {
    throw new Error(`${found.length} lines of ${event} in ${eventsOf(steps).join(', ')}`);
  }
  return found[0]!;
}

// ---------------------------------------------------------------------------------------------
// the journals of an order held against each other
// ---------------------------------------------------------------------------------------------

// what a step may say; the sums, the states, the failures and the notes of money are in the money
// journal, the goods that moved in the stock journal, the words of the buyer and the number of a
// parcel nowhere. A field that is not here is told twice, or belongs to another journal
const STEP_FIELDS: Record<string, string[]> = {
  'return.create': ['source', 'basis', 'reason', 'extendsId', 'items', 'described'],
  'return.units_taken': ['items', 'toReturnId'],
  'return.units_added': ['items'],
  'return.accept': [],
  'return.proof_provide': ['shipmentId', 'carrier'],
  'return.proof_confirm': ['shipmentId', 'buyerPaid', 'moneyLogIds'],
  'return.receive': ['results'],
  'return.result_undo': ['itemId', 'goods', 'notAcceptedReason', 'quantity'],
  'return.split': ['items', 'toReturnId'],
  'return.split_from': ['items', 'fromReturnId'],
  'return.shipment_record': ['direction', 'shipmentId', 'items', 'moneyLogIds'],
  'return.shipment_cost': ['shipmentId', 'moneyLogIds'],
  'return.buyer_paid': ['shipmentId', 'buyerPaid'],
  'return.amount_lower': ['itemId', 'amount', 'note'],
  'return.refund': ['moneyLogIds'],
  'return.refund_settled': ['moneyLogIds'],
  'return.refund_failed': ['moneyLogIds'],
  'return.money_covered': ['itemIds', 'paidUnits', 'delivery'],
  'return.refund_outside': ['moneyLogIds'],
  'return.money_received': ['moneyLogIds'],
  'return.money_received_correct': ['moneyLogIds'],
  'return.close': ['code', 'itemIds', 'note'],
  'return.finish': [],
  'return.reopen': [],
  'return.order_status': ['status'],
};

// how the transfer of a person ended, in a transaction of its own after the line of its start, and
// what may follow of it there
const ENDS = ['return.refund_settled', 'return.refund_failed'];
const CONSEQUENCES = ['return.finish', 'return.reopen', 'return.order_status'];

const idsOf = (said: Record<string, unknown>, field: string) => (said[field] ?? []) as number[];

const only = (where: string, said: Record<string, unknown>, allowed: string[]) =>
  expect([where, Object.keys(said).filter((field) => !allowed.includes(field))]).toEqual([
    where,
    [],
  ]);

export type Journals = {
  // every step of every statement of the order, oldest first
  steps: ReturnStep[];
  // the lines of the admin log about the statements, and the ones of the decisions that name steps:
  // the event, who, and the events of the steps it names
  admin: [event: string, actorId: number, steps: string[]][];
  // the same of the system log: the event, its source, the events of the steps
  system: [event: string, source: string, steps: string[]][];
};

// The journals of an order, after their rules are checked: each line tells only what it is about, a
// line of an action names the steps of its own author and no step is named twice, the admin log has
// admins and root only, every step of them and of the system is named (but the end of a transfer
// in the request of a person and what followed of it), and a step names lines of money of the order
export async function journalsOf(orderId: number): Promise<Journals> {
  const { statements, adminLines, systemLines, moneyIds } = await asAdmin(async (tx) => ({
    statements: await tx.orderReturn.findMany({ where: { orderId }, select: { id: true } }),
    adminLines: await tx.adminAuditLog.findMany({
      where: { entityType: 'order', entityId: orderId },
      orderBy: { id: 'asc' },
      select: { event: true, actorId: true, actorRole: true, meta: true },
    }),
    systemLines: await tx.systemLog.findMany({
      where: { entityType: 'order', entityId: orderId },
      orderBy: { id: 'asc' },
      select: { event: true, source: true, meta: true },
    }),
    moneyIds: (await tx.moneyLog.findMany({ where: { orderId }, select: { id: true } })).map(
      (line) => line.id,
    ),
  }));
  const steps: ReturnStep[] = [];
  for (const { id } of statements) steps.push(...(await stepsOf(id)));
  steps.sort((a, b) => a.id - b.id);
  const byId = new Map(steps.map((step) => [step.id, step]));

  for (const step of steps) {
    only(step.event, step.said, STEP_FIELDS[step.event] ?? []);
    for (const id of idsOf(step.said, 'moneyLogIds')) expect(moneyIds).toContain(id);
  }

  const named = new Set<number>();
  // the steps a line names, all of the author given
  const namedBy = (event: string, said: Record<string, unknown>, author: number | null) =>
    idsOf(said, 'returnLogIds').map((id) => {
      const step = byId.get(id);
      expect([event, step?.actorId, named.has(id)]).toEqual([event, author, false]);
      named.add(id);
      return step!.event;
    });
  const about = (lines: typeof adminLines) =>
    lines
      .map((line) => ({ ...line, said: saidOf(line.meta ?? []) }))
      .filter((line) => line.event.startsWith('return.') || 'returnLogIds' in line.said);

  const admin = about(adminLines).map((line): Journals['admin'][number] => {
    expect(['ADMIN', 'ROOT']).toContain(line.actorRole);
    if (line.event.startsWith('return.')) {
      only(line.event, line.said, ['returnId', 'returnLogIds']);
      expect(statements.map(({ id }) => id)).toContain(line.said.returnId);
    }
    return [line.event, line.actorId, namedBy(line.event, line.said, line.actorId)];
  });
  expect(adminLines.map((line) => line.actorRole)).not.toContain('USER');

  const system = systemLines
    .map((line) => ({ ...line, said: saidOf(line.meta ?? []) }))
    .filter(
      (line) =>
        line.event.startsWith('return.') ||
        line.event === 'payment.refund_settled' ||
        'returnLogIds' in line.said,
    )
    .map((line): Journals['system'][number] => {
      if (line.event === 'payment.refund_settled') {
        only(line.event, line.said, ['moneyLogIds', 'returnLogIds']);
        for (const id of idsOf(line.said, 'moneyLogIds')) expect(moneyIds).toContain(id);
      } else if (line.event.startsWith('return.')) {
        only(line.event, line.said, ['returnId', 'returnLogIds']);
      }
      return [line.event, line.source, namedBy(line.event, line.said, null)];
    });

  let ending = false;
  for (const step of steps) {
    // a buyer's step is in this journal only, and its address too
    if (step.actorRole === 'USER') {
      expect(named.has(step.id)).toBe(false);
      continue;
    }
    expect([step.ip, step.userAgent]).toEqual([null, null]);

    const unnamed = !named.has(step.id);
    ending =
      unnamed &&
      step.actorId !== null &&
      (ENDS.includes(step.event) || (ending && CONSEQUENCES.includes(step.event)));
    expect([step.event, step.actorId, unnamed]).toEqual([step.event, step.actorId, ending]);
  }

  return { steps, admin, system };
}
