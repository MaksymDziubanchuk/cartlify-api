import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { isDeletedEmail } from '@helpers/deletedEmail.js';
import { decimalToNumber } from '@helpers/safeNormalizer.js';
import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';
import { type ReturnClosedMoney } from '@services/email/templates/returns/returnClosed.template.js';

import {
  movementOf,
  lastLineOfRow,
  namesRow,
  namesRowOrOrigin,
  readReturnMoneyLines,
  sumsOf,
  type ReturnMoneyLine,
} from './returnMoneyLines.helper.js';

// what the mails of the money of a statement tell: the statement, its lines, and the money of each

// cents without float math
export const cents = (value: number) => Math.round(value * 100);

export async function loadStatement(returnId: number) {
  return tx(async (tx) => {
    await setAdminContext(tx);

    // a query reads at most two relations side by side, so the rows and the buyer are read apart
    const row = await tx.orderReturn.findUnique({
      where: { id: returnId },
      select: {
        id: true,
        orderId: true,
        number: true,
        basis: true,
        source: true,
        reason: true,
        closedAt: true,
        closeCode: true,
        contactName: true,
        contactEmail: true,
        splitFromId: true,
      },
    });
    if (!row) return null;

    const items = await tx.orderReturnItem.findMany({
      where: { returnId },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        quantity: true,
        goods: true,
        money: true,
        amount: true,
        notAcceptedReason: true,
        splitFromId: true,
        backShipmentId: true,
        orderItem: {
          select: {
            productName: true,
            variantId: true,
            unitPrice: true,
            product: { select: { name: true } },
          },
        },
      },
    });

    const order = await tx.order.findUnique({
      where: { id: row.orderId },
      select: { user: { select: { name: true, deletedAt: true, locale: true } } },
    });

    // what the money of the statement did, from the money journal (with the money already with the
    // buyer its parts covered took: what a bank gave for a dispute, a refund made by hand)
    const lines = (await readReturnMoneyLines(tx, [returnId])).get(returnId) ?? [];

    // a statement of the public form is greeted by the name given there, as its first mail was:
    // the one who sent it may not be the holder of the account; so is one of a deleted account, by
    // the name the admin wrote with the contact, as the mail of its registration was
    const publicForm = row.source === 'form_code' || row.source === 'form_manual';
    const deleted = order?.user?.deletedAt != null;

    return {
      ...row,
      items,
      lines,
      userName: publicForm || deleted ? row.contactName : (order?.user?.name ?? null),
      // a form has no account to read a language from: its mails go in the shop's language
      locale: publicForm ? null : (order?.user?.locale ?? null),
      // the mails go to the email of the statement: the contact the admin wrote for a deleted
      // account; the address of the deleted account itself leads nowhere
      noAddress: isDeletedEmail(row.contactEmail),
    };
  });
}

export type Statement = NonNullable<Awaited<ReturnType<typeof loadStatement>>>;

type Row = Statement['items'][number];

// what root kept of the money of the rows for the value the goods lost (the price of their units
// less what they give back), and the goods it was kept for; the note of root stays the shop's
export function withheldOf(rows: Row[], locale: string) {
  const names = new Set<string>();
  let kept = 0;
  for (const row of rows) {
    const price = cents(decimalToNumber(row.orderItem.unitPrice) * row.quantity);
    const lowered = price - cents(decimalToNumber(row.amount));
    if (lowered > 0) {
      kept += lowered;
      names.add(itemNameOf(row.orderItem, locale));
    }
  }
  return { withheldAmount: kept / 100, withheldItems: [...names] };
}

// the same item named by its parts once, with its units added
export function linesOf(rows: Row[], locale: string, why?: (row: Row) => string) {
  const lines = new Map<string, { quantity: number; why: string }>();
  for (const row of rows) {
    const name = itemNameOf(row.orderItem, locale);
    const reason = why ? why(row) : '';
    const key = `${name}\n${reason}`;
    const line = lines.get(key);
    lines.set(key, { quantity: (line?.quantity ?? 0) + row.quantity, why: reason });
  }
  return [...lines].map(([key, line]) => ({
    name: key.split('\n')[0]!,
    quantity: line.quantity,
    why: line.why,
  }));
}

// the movement of the money journal the money of a row stands on: the line the row names (the
// goods of a transfer, money sent outside the app, the failure of a transfer) with its parts
// the lines of the goods that paid a row: the line it names, and each part of its money that went
// and did not fail (a row is paid in parts when the payment held only some of it)
function paidLinesOfRow(statement: Statement, row: Row): ReturnMoneyLine[] {
  const failed = new Set(
    statement.lines.filter((one) => one.event === 'money.refund_failed').map((one) => one.coversId),
  );
  return statement.lines.filter(
    (one) =>
      one.part === 'goods' &&
      (one.event === 'money.refund' || one.event === 'money.outside') &&
      !failed.has(one.id) &&
      namesRowOrOrigin(one, statement.items, row.id),
  );
}

// what money already with the buyer paid of a row, as the part covered of its movement (no line of
// the journal: the row records it)
function coverPartOfRow(statement: Statement, row: Row): ReturnMoneyLine | null {
  return statement.lines.find((one) => one.part === 'covered' && namesRow(one, row.id)) ?? null;
}

// the line of the last money of a row: the line it names, or, for a row paid in part that waits
// for the rest naming none, the last part of it that went; for a row only money already with the
// buyer paid, its part covered
export function lineOfRow(statement: Statement, row: Row): ReturnMoneyLine | null {
  return lastLineOfRow(statement.lines, statement.items, row);
}

// a movement once: a transfer by its key, money with no key by its moment (the rows paid by money
// already with the buyer in one movement share it)
const movementKey = (line: ReturnMoneyLine) =>
  line.transferKey ?? `${line.event}@${line.createdAt.getTime()}`;

function movementOfRow(statement: Statement, row: Row): ReturnMoneyLine[] {
  const line = lineOfRow(statement, row);
  return line ? movementOf(statement.lines, line) : [];
}

// what the rows took back in all: the units and the delivery, less the way back the buyer owes,
// in cents; the rows of one movement share its parts, each movement counts once
export function moneyOf(statement: Statement, rows: Row[]) {
  const seen = new Set<string>();
  const sum = { total: 0, delivery: 0, deduction: 0, wayBack: 0 };

  for (const row of rows) {
    const line = lineOfRow(statement, row);
    if (!line || seen.has(movementKey(line))) continue;
    seen.add(movementKey(line));

    const sums = sumsOf(movementOfRow(statement, row));
    sum.total += cents(sums.total);
    sum.delivery += cents(sums.delivery);
    sum.deduction += cents(sums.deduction);
    sum.wayBack += cents(sums.wayBack);
  }

  return sum;
}

// what money already with the buyer paid of a movement, in cents, by where it came from: what the
// bank gave for a dispute, or a refund made by hand in the dashboard of the provider (earlier);
// never more than the movement gave, and the rest of it is what the movement itself sent
function coveredOf(statement: Statement, parts: ReturnMoneyLine[]) {
  let rest = cents(sumsOf(parts).total);
  const sum = { bank: 0, earlier: 0, rest: 0 };

  for (const part of parts.filter((one) => one.part === 'covered')) {
    const covered = Math.min(rest, cents(part.amount));
    const source = statement.lines.find((one) => one.id === part.coversId);
    if (source?.purpose === 'dispute') sum.bank += covered;
    else sum.earlier += covered;
    rest -= covered;
  }

  return { ...sum, rest };
}

// what money already with the buyer paid of the rows, each movement once
export function coveredOfRows(statement: Statement, rows: Row[]) {
  const seen = new Set<string>();
  const sum = { bank: 0, earlier: 0 };

  for (const row of rows) {
    const line = lineOfRow(statement, row);
    if (!line || seen.has(movementKey(line))) continue;
    seen.add(movementKey(line));

    const covered = coveredOf(statement, movementOfRow(statement, row));
    sum.bank += covered.bank;
    sum.earlier += covered.earlier;
  }

  return sum;
}

// where the money of the rows came from, for the mail of the end, each movement once: the parts money already there covered go to the source of that
// money (what the bank gave for a dispute; a refund made by hand in the dashboard of the provider
// went the way the buyer paid), the rest to the movement itself (a transfer went the way the buyer
// paid; money root sent another way has its way and its day)
export function moneySourcesOf(statement: Statement, rows: Row[]): ReturnClosedMoney {
  const seen = new Set<string>();
  const sum = { bank: 0, card: 0 };
  const outside: { cents: number; method: string; sentOn: Date }[] = [];

  // every part of the money of a row, once: a row paid in parts went more than one way
  for (const line of rows.flatMap((row) => {
    const paid = paidLinesOfRow(statement, row);
    const cover = paid.length ? null : coverPartOfRow(statement, row);
    return cover ? [cover] : paid;
  })) {
    if (seen.has(movementKey(line))) continue;
    seen.add(movementKey(line));

    const covered = coveredOf(statement, movementOf(statement.lines, line));
    sum.bank += covered.bank;
    sum.card += covered.earlier;
    const rest = covered.rest;

    if (line.event === 'money.outside' && line.method) {
      outside.push({ cents: rest, method: line.method, sentOn: line.happenedAt ?? line.createdAt });
    } else {
      sum.card += rest;
    }
  }

  return {
    bank: sum.bank / 100,
    card: sum.card / 100,
    outside: outside.map((one) => ({
      amount: one.cents / 100,
      method: one.method,
      sentOn: one.sentOn,
    })),
  };
}
