import { t } from '@config/i18n.js';
import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { failureOf } from '@helpers/failureOf.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { returnCodeOf } from '@helpers/returns.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { shopCurrency } from '@providers/payments/index.js';
import { buildOrderCancelledByBankTemplate } from '@services/email/templates/orders/orderCancelledByBank.template.js';
import { buildOrderCancelledRefundedTemplate } from '@services/email/templates/orders/orderCancelledRefunded.template.js';
import { buildReturnClosedTemplate } from '@services/email/templates/returns/returnClosed.template.js';
import { buildReturnRefundFailedTemplate } from '@services/email/templates/returns/returnRefundFailed.template.js';
import { buildReturnRefundedTemplate } from '@services/email/templates/returns/returnRefunded.template.js';
import { buildReturnReimbursedTemplate } from '@services/email/templates/returns/returnReimbursed.template.js';
import { buildReturnSentBackTemplate } from '@services/email/templates/returns/returnSentBack.template.js';
import { buildReturnSplitTemplate } from '@services/email/templates/returns/returnSplit.template.js';

import { lastLineOfRow, wayBackOutsideOf, wayBackSentOf } from './returnMoneyLines.helper.js';

import type { ReturnMailLogger } from './sendReturnByShopEmail.helper.js';
import {
  cents,
  loadStatement,
  withheldOf,
  linesOf,
  lineOfRow,
  moneyOf,
  coveredOfRows,
  moneySourcesOf,
  type Statement,
} from './returnMoneyMailData.helper.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import type { TrackedMail } from '@services/email/mailKinds.js';

// the mails of the money of a statement: the money is back, the statement is closed, the money
// could not go to the card; the mail of the goods the shop sent back to the buyer, and the mail of
// the units that left a statement for one of their own. They go to the email of the statement (a buyer whose account is gone
// still gets the answers), after the money or the closing is kept: a mail that fails is only
// logged, with the statement id and not the address

// frontend page of an order (WEB_PAGE_ORDER)
const orderPage = (orderId: number) => webPageUrl(env.WEB_PAGE_ORDER, { id: orderId });

const common = (statement: Statement) => ({
  orderId: statement.orderId,
  code: returnCodeOf(statement.basis, statement.orderId, statement.number),
  timeZone: env.SHOP_TIME_ZONE,
  orderUrl: orderPage(statement.orderId),
  currency: shopCurrency(),
  supportEmail: shopSettings().emailReplyTo,
  appName: shopSettings().shopName,
  locale: mailLocaleOf(statement.locale),
  logoUrl: shopSettings().logoUrl,
  ...(statement.userName ? { userName: statement.userName } : {}),
});

// the kinds of these mails: of the statement, and of its order when the statement cancels it
type StatementMail = Extract<
  TrackedMail,
  `return${string}` | 'orderCancelledRefunded' | 'orderCancelledByBank'
>;

async function send(
  kind: StatementMail,
  statement: Statement,
  mail: { subject: string; text: string; html: string },
) {
  if (statement.noAddress) return;

  await sendEmail({
    mail: kind,
    about: kind.startsWith('order') ? { orderId: statement.orderId } : { returnId: statement.id },
    to: statement.contactEmail,
    ...mail,
  });
}

// the money of these rows is back: when the statement is over it is the mail that closes it (the
// units that went back and those that did not, with the money in all), else the mail that tells
// the money of this transfer
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendReturnMoneyEmail(
  returnId: number,
  itemIds: number[],
  log: ReturnMailLogger,
): Promise<void> {
  await whileOwed({ kind: 'return.money', args: [returnId, itemIds] }, () =>
    sendReturnMoneyEmailOnce(returnId, itemIds, log),
  );
}

async function sendReturnMoneyEmailOnce(
  returnId: number,
  itemIds: number[],
  log: ReturnMailLogger,
): Promise<void> {
  try {
    const statement = await loadStatement(returnId);
    if (!statement) {
      log.warn({ returnId }, 'return mail skipped: the statement is gone');
      return;
    }

    // a statement of the system cancelled an order whose money went back another way: its own mail
    // (a refusal the carrier told is a statement of the buyer's refusal, with the usual mails)
    if (statement.source === 'system' && statement.reason !== 'refused') {
      await sendSystemCancel(statement, itemIds);
      return;
    }

    // closed by the money of this transfer: the code root closed other rows with is not its reason
    if (statement.closedAt) {
      await sendClosed(statement, false);
      return;
    }

    // the rows the money went for: refunded, or paid in part when the payment held only some of
    // it (the rest goes outside the app, and the mail of the end tells it)
    const rows = statement.items.filter(
      (row) =>
        itemIds.includes(row.id) && (row.money === 'refunded' || row.money === 'not_refunded'),
    );
    if (!rows.length) return;

    const money = moneyOf(statement, rows);
    const covered = coveredOfRows(statement, rows);
    // money sent outside the app: its way and the day it went
    const outside = rows
      .map((row) => lineOfRow(statement, row))
      .find((line) => line?.event === 'money.outside' && line.method);
    await send(
      'returnRefunded',
      statement,
      buildReturnRefundedTemplate({
        ...common(statement),
        items: linesOf(rows, mailLocaleOf(statement.locale)).map(({ name, quantity }) => ({
          name,
          quantity,
        })),
        amount: money.total / 100,
        deliveryAmount: money.delivery / 100,
        deductionAmount: money.deduction / 100,
        wayBackAmount: money.wayBack / 100,
        bankAmount: covered.bank / 100,
        earlierAmount: covered.earlier / 100,
        ...withheldOf(rows, mailLocaleOf(statement.locale)),
        ...(outside
          ? { outsideMethod: outside.method, sentOn: outside.happenedAt ?? outside.createdAt }
          : {}),
      }),
    );
  } catch (err) {
    // tried again later by the worker of the money (src/redis/mailRetries.ts)
    await queueDutyMail(
      { kind: 'return.money', args: [returnId, itemIds] },
      { entityType: 'other', entityId: null, returnId },
      log,
    );
    log.error({ ...failureOf(err), returnId }, 'return money mail was not sent');
  }
}

// what the buyer has back of a statement of the system, in cents: what the bank gave by a dispute
// (the parts covered by it), and what went the way the buyer paid or another way (refunds made by
// hand in the dashboard of the provider, the transfers of the statement, money sent outside the app)
function systemMoneyOf(statement: Statement) {
  const sources = moneySourcesOf(
    statement,
    statement.items.filter((row) => row.money === 'refunded'),
  );
  const outside = sources.outside.reduce((all, one) => all + cents(Number(one.amount)), 0);

  return { bank: cents(Number(sources.bank)), sent: cents(Number(sources.card)) + outside };
}

// The mail of a statement the system made to cancel an order that was not sent, once its rows are
// refunded: all of the payment went back by hand in the dashboard of the provider (provider_refund:
// the order is cancelled and the money is sent), or the bank decided a dispute of it for the buyer
// (dispute_lost: what the bank gave back, and what the shop sent of the rest). It takes the place of
// the mails of a statement of the shop: the buyer never asked for a return
async function sendSystemCancel(statement: Statement, itemIds: number[]) {
  const done = statement.items.some((row) => itemIds.includes(row.id) && row.money === 'refunded');
  if (!done) return;

  const money = systemMoneyOf(statement);

  if (statement.reason === 'provider_refund') {
    await send(
      'orderCancelledRefunded',
      statement,
      buildOrderCancelledRefundedTemplate({
        ...common(statement),
        amount: (money.bank + money.sent) / 100,
      }),
    );
  } else if (statement.reason === 'dispute_lost') {
    await send(
      'orderCancelledByBank',
      statement,
      buildOrderCancelledByBankTemplate({
        ...common(statement),
        bankAmount: money.bank / 100,
        sentAmount: money.sent / 100,
      }),
    );
  }
}

// the statement is over: what went back and what did not. withCode: root closed it just now, the
// code it gave says why in words; a statement closed by its goods or its money has no such reason
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendReturnClosedEmail(
  returnId: number,
  log: ReturnMailLogger,
  opts: { withCode?: boolean } = {},
): Promise<void> {
  await whileOwed({ kind: 'return.closed', args: [returnId, opts] }, () =>
    sendReturnClosedEmailOnce(returnId, log, opts),
  );
}

async function sendReturnClosedEmailOnce(
  returnId: number,
  log: ReturnMailLogger,
  opts: { withCode?: boolean } = {},
): Promise<void> {
  try {
    const statement = await loadStatement(returnId);
    if (!statement) {
      log.warn({ returnId }, 'return mail skipped: the statement is gone');
      return;
    }
    if (!statement.closedAt) return;

    await sendClosed(statement, opts.withCode === true);
  } catch (err) {
    // tried again later by the worker of the money (src/redis/mailRetries.ts)
    await queueDutyMail(
      { kind: 'return.closed', args: [returnId, opts] },
      { entityType: 'other', entityId: null, returnId },
      log,
    );
    log.error({ ...failureOf(err), returnId }, 'return closed mail was not sent');
  }
}

async function sendClosed(statement: Statement, withCode: boolean) {
  const refunded = statement.items.filter((row) => row.money === 'refunded');
  const declined = statement.items.filter((row) => row.money === 'refused');
  const locale = mailLocaleOf(statement.locale);

  await send(
    'returnClosed',
    statement,
    buildReturnClosedTemplate({
      ...common(statement),
      // a form without a code can come from anybody who knows the number and the name of the
      // recipient: its mails never say what the order holds (its first mail does not either)
      hideItems: statement.source === 'form_manual',
      refunded: linesOf(refunded, mailLocaleOf(statement.locale)).map(({ name, quantity }) => ({
        name,
        quantity,
      })),
      declined: linesOf(declined, mailLocaleOf(statement.locale), (row) =>
        row.goods === 'not_accepted' && row.notAcceptedReason
          ? t(`notAcceptedReasons.${row.notAcceptedReason}`, locale)
          : t('returnClosed.goodsNotArrived', locale),
      ),
      money: moneySourcesOf(statement, refunded),
      ...withheldOf(refunded, mailLocaleOf(statement.locale)),
      closeCode: withCode ? statement.closeCode : null,
    }),
  );
}

// the card can no longer take the money: the buyer is told the shop will write about another way
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendReturnRefundFailedEmail(
  returnId: number,
  itemIds: number[],
  log: ReturnMailLogger,
  sentBack = false,
): Promise<void> {
  await whileOwed({ kind: 'return.refund_failed', args: [returnId, itemIds, sentBack] }, () =>
    sendReturnRefundFailedEmailOnce(returnId, itemIds, log, sentBack),
  );
}

async function sendReturnRefundFailedEmailOnce(
  returnId: number,
  itemIds: number[],
  log: ReturnMailLogger,
  // the money had gone to the card and its bank sent it back
  sentBack = false,
): Promise<void> {
  try {
    const statement = await loadStatement(returnId);
    if (!statement) {
      log.warn({ returnId }, 'return mail skipped: the statement is gone');
      return;
    }

    // the rows of the transfer the card did not take: the failure is the line the row names
    const rows = statement.items.filter(
      (row) =>
        itemIds.includes(row.id) &&
        row.money === 'failed' &&
        lastLineOfRow(statement.lines, statement.items, row)?.failure === 'card_unavailable',
    );
    if (!rows.length) return;

    // what the card was asked to take: the money already with the buyer that the transfer took
    // first (a refund made by hand, what a bank gave) did not go to the card and did not fail
    const covered = coveredOfRows(statement, rows);
    await send(
      'returnRefundFailed',
      statement,
      buildReturnRefundFailedTemplate({
        ...common(statement),
        amount: (moneyOf(statement, rows).total - covered.bank - covered.earlier) / 100,
        sentBack,
      }),
    );
  } catch (err) {
    // tried again later by the worker of the money (src/redis/mailRetries.ts)
    await queueDutyMail(
      { kind: 'return.refund_failed', args: [returnId, itemIds, sentBack] },
      { entityType: 'other', entityId: null, returnId },
      log,
    );
    log.error({ ...failureOf(err), returnId }, 'return refund failed mail was not sent');
  }
}

// the shop paid the buyer back the cost of sending the goods back with nothing else: by a transfer of
// its own to the payment (transferKey, once the provider told it sent), or outside the app (a
// transfer could not hold it). The buyer is told how much, how and when
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendReturnReimbursedEmail(
  returnId: number,
  log: ReturnMailLogger,
  transferKey?: string,
): Promise<void> {
  await whileOwed({ kind: 'return.reimbursed', args: [returnId, transferKey ?? null] }, () =>
    sendReturnReimbursedEmailOnce(returnId, log, transferKey),
  );
}

async function sendReturnReimbursedEmailOnce(
  returnId: number,
  log: ReturnMailLogger,
  transferKey?: string,
): Promise<void> {
  try {
    const statement = await loadStatement(returnId);
    if (!statement) {
      log.warn({ returnId }, 'return mail skipped: the statement is gone');
      return;
    }
    // by a transfer of its own (the key names it, told sent), or outside the app
    const sent = transferKey ? wayBackSentOf(statement.lines, transferKey) : null;
    const paid = transferKey ? null : wayBackOutsideOf(statement.lines);
    if (!sent && !paid?.method) return;

    await send(
      'returnReimbursed',
      statement,
      buildReturnReimbursedTemplate({
        ...common(statement),
        amount: -(sent ?? paid!).amount,
        method: sent ? 'provider' : paid!.method!,
        sentOn: sent ? (sent.stateAt ?? sent.createdAt) : (paid!.happenedAt ?? paid!.createdAt),
      }),
    );
  } catch (err) {
    // tried again later by the worker of the money (src/redis/mailRetries.ts)
    await queueDutyMail(
      { kind: 'return.reimbursed', args: [returnId, transferKey ?? null] },
      { entityType: 'other', entityId: null, returnId },
      log,
    );
    log.error({ ...failureOf(err), returnId }, 'return reimbursed mail was not sent');
  }
}

// an admin sent goods the shop did not accept back to the buyer: the units the parcel carries, its
// carrier and its number
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendReturnSentBackEmail(
  returnId: number,
  shipmentId: number,
  log: ReturnMailLogger,
): Promise<void> {
  await whileOwed({ kind: 'return.sent_back', args: [returnId, shipmentId] }, () =>
    sendReturnSentBackEmailOnce(returnId, shipmentId, log),
  );
}

async function sendReturnSentBackEmailOnce(
  returnId: number,
  shipmentId: number,
  log: ReturnMailLogger,
): Promise<void> {
  try {
    const statement = await loadStatement(returnId);
    if (!statement) {
      log.warn({ returnId }, 'return mail skipped: the statement is gone');
      return;
    }
    const parcel = await tx(async (tx) => {
      await setAdminContext(tx);
      return tx.orderShipment.findUnique({
        where: { id: shipmentId },
        select: { carrier: true, trackingNumber: true, trackingUrl: true },
      });
    });
    const rows = statement.items.filter((row) => row.backShipmentId === shipmentId);
    if (!parcel || !rows.length) return;

    await send(
      'returnSentBack',
      statement,
      buildReturnSentBackTemplate({
        ...common(statement),
        items: linesOf(rows, mailLocaleOf(statement.locale)),
        carrier: parcel.carrier,
        trackingNumber: parcel.trackingNumber,
        trackingUrl: parcel.trackingUrl,
      }),
    );
  } catch (err) {
    // tried again later by the worker of the money (services/email/mailDuty.ts)
    await queueDutyMail(
      { kind: 'return.sent_back', args: [returnId, shipmentId] },
      { entityType: 'other', entityId: null, returnId },
      log,
    );
    log.error({ ...failureOf(err), returnId }, 'return sent back mail was not sent');
  }
}

// units of a statement went into a statement of their own, sent back in a parcel of their own: the
// buyer is told its code, the statement they left and the units
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendReturnSplitEmail(returnId: number, log: ReturnMailLogger): Promise<void> {
  await whileOwed({ kind: 'return.split', args: [returnId] }, () =>
    sendReturnSplitEmailOnce(returnId, log),
  );
}

async function sendReturnSplitEmailOnce(returnId: number, log: ReturnMailLogger): Promise<void> {
  try {
    const statement = await loadStatement(returnId);
    if (!statement || statement.splitFromId === null) {
      log.warn({ returnId }, 'return mail skipped: the statement is gone');
      return;
    }
    const from = await loadStatement(statement.splitFromId);
    if (!from) {
      log.warn({ returnId }, 'return mail skipped: the statement is gone');
      return;
    }

    await send(
      'returnSplit',
      statement,
      buildReturnSplitTemplate({
        ...common(statement),
        fromCode: returnCodeOf(from.basis, from.orderId, from.number),
        items: linesOf(statement.items, mailLocaleOf(statement.locale)),
      }),
    );
  } catch (err) {
    // tried again later by the worker of the money (services/email/mailDuty.ts)
    await queueDutyMail(
      { kind: 'return.split', args: [returnId] },
      { entityType: 'other', entityId: null, returnId },
      log,
    );
    log.error({ ...failureOf(err), returnId }, 'return split mail was not sent');
  }
}
