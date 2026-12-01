import { returnCodeOf } from '@helpers/returns.js';
import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';
import {
  lastLineOfRow,
  readReturnMoneyLines,
  rowSharesOf,
  sentAtOf,
} from '@routes/api/returns/services/helpers/returnMoneyLines.helper.js';

import type { Prisma } from '@prisma/client';

// the parcel the goods of a statement went back to the shop in, as the export gives it: when it was
// told, the carrier, the number and the link, and what the person paid the carrier; all empty while
// no parcel was told
function proofOf(
  parcel:
    | {
        // a parcel of a statement is sent from the start (order_shipments_state_chk), never empty
        shippedAt: Date | null;
        carrier: string | null;
        trackingNumber: string | null;
        trackingUrl: string | null;
        buyerPaid: { toString(): string } | null;
      }
    | undefined,
) {
  return {
    providedAt: parcel?.shippedAt ?? null,
    carrier: parcel?.carrier ?? null,
    trackingNumber: parcel?.trackingNumber ?? null,
    trackingUrl: parcel?.trackingUrl ?? null,
    buyerPaid: parcel?.buyerPaid ? parcel.buyerPaid.toString() : null,
  };
}

// the statements of return of the orders as the export gives them, by the order: what is the
// person's own (their words, their data, their money, the parcel they sent). The money of a
// statement comes from its lines of the money journal
export async function readExportReturns(
  tx: Prisma.TransactionClient,
  orderIds: number[],
  email: string,
) {
  const statements = await tx.orderReturn.findMany({
    where: { orderId: { in: orderIds } },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      orderId: true,
      number: true,
      extendsId: true,
      statedAt: true,
      source: true,
      basis: true,
      reason: true,
      description: true,
      contactName: true,
      contactEmail: true,
      ip: true,
      userAgent: true,
      closeCode: true,
      closedAt: true,
    },
  });
  // the parcels the goods of the statements went back to the shop in
  const statementParcels = await tx.orderShipment.findMany({
    where: {
      returnId: { in: statements.map((statement) => statement.id) },
      direction: 'to_shop',
    },
    select: {
      returnId: true,
      shippedAt: true,
      carrier: true,
      trackingNumber: true,
      trackingUrl: true,
      buyerPaid: true,
    },
  });
  const statementRows = await tx.orderReturnItem.findMany({
    where: { returnId: { in: statements.map((statement) => statement.id) } },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      returnId: true,
      quantity: true,
      goods: true,
      money: true,
      amount: true,
      splitFromId: true,
      refusedCode: true,
      notAcceptedReason: true,
      orderItem: {
        select: {
          productId: true,
          variantId: true,
          productName: true,
          product: { select: { name: true } },
        },
      },
    },
  });

  // what the money of the statements did: their lines of the money journal, oldest first
  const statementMoney = await readReturnMoneyLines(
    tx,
    statements.map((statement) => statement.id),
  );

  // a form without a code can come from anybody who knows the number and the name of the
  // recipient: what its sender wrote (the contact, the address, the browser, the words) is the
  // person's only when the shop took it for theirs (money went back for it) or its email is the
  // one of the account, and never when root closed it as not of the buyer
  const accountEmail = email.toLowerCase();
  const own = new Set(
    statements
      .filter(
        (statement) =>
          statement.source !== 'form_manual' ||
          (statement.closeCode !== 'not_buyer' &&
            (statement.contactEmail.toLowerCase() === accountEmail ||
              statementRows.some(
                (row) => row.returnId === statement.id && row.money === 'refunded',
              ))),
      )
      .map((statement) => statement.id),
  );

  return (orderId: number) =>
    statements
      .filter((statement) => statement.orderId === orderId)
      .map(
        ({
          orderId: _orderId,
          number,
          contactName,
          contactEmail,
          ip,
          userAgent,
          description,
          closeCode: _closeCode,
          ...statement
        }) => {
          const lines = statementMoney.get(statement.id) ?? [];
          const shares = rowSharesOf(lines);

          return {
            ...statement,
            code: returnCodeOf(statement.basis, orderId, number),
            // the words of an admin on a statement of the shop are a note of the shop; the address
            // and the browser of it are of the admin
            description: own.has(statement.id) && statement.source !== 'admin' ? description : null,
            contact: own.has(statement.id) ? { name: contactName, email: contactEmail } : null,
            ip: own.has(statement.id) && statement.source !== 'admin' ? ip : null,
            userAgent: own.has(statement.id) && statement.source !== 'admin' ? userAgent : null,
            // the parcel the goods went back in: the carrier, the number and the link, and
            // what the person paid the carrier
            proof: proofOf(statementParcels.find((parcel) => parcel.returnId === statement.id)),
            items: statementRows
              .filter((row) => row.returnId === statement.id)
              .map((row) => {
                // the line that put the money of the row where it stands
                const line = lastLineOfRow(lines, statementRows, row);
                const share = shares.get(row.id);

                return {
                  productId: row.orderItem.productId,
                  variantId: row.orderItem.variantId,
                  name: itemNameOf(row.orderItem),
                  quantity: row.quantity,
                  money: row.money,
                  amount: row.amount.toString(),
                  // the delivery that went back with the row, and the cost of the way back taken
                  // off its money
                  deliveryShare: String(share?.delivery ?? 0),
                  shippingDeduction: String(share?.deduction ?? 0),
                  refundedAt: row.money === 'refunded' ? sentAtOf(line) : null,
                  // why the money was refused, as the order of the buyer says it: the goods not
                  // accepted, or not arrived (with the code root closed the row with)
                  refusal:
                    row.money !== 'refused'
                      ? null
                      : row.goods === 'not_accepted'
                        ? row.notAcceptedReason
                        : (row.refusedCode ?? 'not_arrived'),
                  outside:
                    row.money === 'refunded' && line?.event === 'money.outside' && line.method
                      ? { method: line.method, note: line.note }
                      : null,
                };
              }),
          };
        },
      );
}
