import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { failureOf } from '@helpers/failureOf.js';
import type { MailKind } from '@services/email/mailKinds.js';
import { queueDutyMail } from '@services/email/mailDuty.js';
import { forgetMailRetry, queuedAgain, takeDueMailRetries } from '@redis/mailRetries.js';
import { sendPasswordChangedEmail } from '@routes/api/auth/services/helpers/sendPasswordChangedEmail.helper.js';
import { sendTwoFactorNoticeEmail } from '@routes/api/auth/services/helpers/sendTwoFactorNoticeEmail.helper.js';
import { sendReceiptEmail } from '@routes/api/orders/services/helpers/receiptMail.helper.js';
import type { OrderNoticeKind } from '@routes/api/orders/services/helpers/orderNotices.helper.js';
import { sendOrderNoticeEmail } from '@routes/api/orders/services/helpers/sendOrderNoticeEmail.helper.js';
import { sendReturnAcceptedEmail } from '@routes/api/returns/services/helpers/sendReturnAcceptedEmail.helper.js';
import { sendReturnChangedEmail } from '@routes/api/returns/services/helpers/sendReturnChangedEmail.helper.js';
import { sendAccountBlockedEmail } from '@routes/api/users/services/blockUser.service.js';
import { resendEmailChanged } from '@routes/api/users/services/emailChange.service.js';
import { sendAccountDeletedEmail } from '@routes/api/users/services/helpers/accountDeletedEmail.helper.js';
import { sendReturnByShopEmail } from '@routes/api/returns/services/helpers/sendReturnByShopEmail.helper.js';
import {
  sendReturnReceivedEmail,
  type ReturnReceivedTo,
} from '@routes/api/returns/services/helpers/sendReturnReceivedEmail.helper.js';
import {
  sendReturnClosedEmail,
  sendReturnMoneyEmail,
  sendReturnRefundFailedEmail,
  sendReturnReimbursedEmail,
  sendReturnSentBackEmail,
  sendReturnSplitEmail,
} from '@routes/api/returns/services/helpers/returnMoneyMail.helper.js';

import {
  sendCompensationSentEmail,
  sendPaymentRefundedEmail,
  sendPaymentRefundFailedEmail,
  sendPaymentRefundOutsideEmail,
  type PaymentRefundMailLogger,
} from './paymentRefundMails.helper.js';

// The mails about money, and the other mails the shop owes a person (the statements the law asks
// for, the receipt of an order, the safety of an account), that did not go, tried again (decision 8
// of the check of the logic, decision 1 of its second and of its third check): the worker of the
// money takes the ones whose time came and sends each again with the arguments it was queued with. A
// mail that fails again is queued again by its sender, with one try more (after the last one the
// sender writes the line mail.failed of the system log); one that goes forgets its tries. A sender
// that throws (a read of the database that failed before its own try) failed the try too: the pass
// queues the mail again itself, with one try more, and the last one writes mail.failed. A kind no
// sender knows is dropped with an error in the log

type Send = (args: unknown[], log: PaymentRefundMailLogger) => Promise<void>;

// whether the account a mail of the safety of an account is for is gone: such a mail carries the
// address it was first sent to, and an account deleted meanwhile (its queue emptied before this mail
// stood in it, or without Redis) gets nothing more. A mail without an account is sent
async function accountGone(arg: unknown): Promise<boolean> {
  const userId = Number((arg as { userId?: unknown } | null)?.userId);
  if (!Number.isInteger(userId) || userId < 1) return false;
  const account = await tx(async (db) => {
    await setAdminContext(db);
    return db.user.findUnique({ where: { id: userId }, select: { deletedAt: true } });
  });
  return account === null || account.deletedAt !== null;
}

// whether a pickup still waits for its buyer at the shop: shipped (ready), marked ready, a unit no
// statement holds (item_units_stated, db/05). A notice of a ready pickup tried again after the buyer
// collected it, or after a statement took it back, would tell what is no longer so
async function pickupWaits(orderId: number): Promise<boolean> {
  const [row] = await tx(async (db) => {
    await setAdminContext(db);
    return db.$queryRaw<{ waits: boolean }[]>`
      select exists (
        select 1
        from cartlify.orders as o
        join cartlify.order_deliveries as d
          on d."orderId" = o.id and d.method = 'pickup'::cartlify."DeliveryMethod"
        where o.id = ${orderId}::int
          and o.status = 'shipped'::cartlify."OrderStatus"
          and o."pickupReadyAt" is not null
          and exists (
            select 1 from cartlify.order_items as oi
            where oi."orderId" = o.id and oi.quantity > cartlify.item_units_stated(oi.id)
          )
      ) as waits
    `;
  });
  return row?.waits === true;
}

// whether an account is still blocked: the mail of the block tried again after root lifted it, or
// after the account went, would tell what is no longer so
async function stillBlocked(arg: unknown): Promise<boolean> {
  const userId = Number(arg);
  const account = await tx(async (db) => {
    await setAdminContext(db);
    return db.user.findUnique({
      where: { id: userId },
      select: { blockedAt: true, deletedAt: true },
    });
  });
  return account !== null && account.blockedAt !== null && account.deletedAt === null;
}

// Each kind the pass of the queue knows (item 16 of the last round of the logic): the mails it sends
// (services/email/mailKinds.ts) and whether the mail is still for the person when it goes again, days
// later perhaps: a look at the state it tells of (a mail no longer due is forgotten without a try,
// as every other forgotten mail, with no line of the log), or why it always is (always: the mail
// tells a thing that happened and stays so; sender: the sender itself reads the state before it
// sends). The test tests/unit/services/email/dutyMails.test.ts holds every kind to it
type Retry = {
  mails: readonly MailKind[];
  due: ((args: unknown[]) => Promise<boolean>) | { always: string } | { sender: string };
  send: Send;
};

const MONEY_MOVED = 'the money moved: the buyer is owed the word of it whatever came after';
const STATEMENT_STEP = 'a step of the statement that was taken: the person is owed the word of it';

const RETRIES: Record<string, Retry> = {
  'payment.refunded': {
    mails: ['orderPaymentRefunded'],
    due: { always: MONEY_MOVED },
    send: (args, log) => sendPaymentRefundedEmail(args[0] as any, log),
  },
  'payment.refund_failed': {
    mails: ['orderPaymentRefundFailed'],
    due: { always: MONEY_MOVED },
    send: (args, log) => sendPaymentRefundFailedEmail(args[0] as any, log),
  },
  'payment.compensation': {
    mails: ['orderCompensationSent'],
    due: { always: MONEY_MOVED },
    send: (args, log) => sendCompensationSentEmail(args[0] as any, log),
  },
  'payment.refund_outside': {
    mails: ['orderPaymentRefundOutside'],
    due: { always: MONEY_MOVED },
    // the day the money went comes back as a text of json
    send: (args, log) => {
      const sent = args[0] as any;
      return sendPaymentRefundOutsideEmail({ ...sent, sentOn: new Date(sent.sentOn) }, log);
    },
  },
  'return.money': {
    mails: ['returnRefunded', 'returnClosed', 'orderCancelledRefunded', 'orderCancelledByBank'],
    due: { always: MONEY_MOVED },
    send: (args, log) => sendReturnMoneyEmail(args[0] as number, args[1] as number[], log),
  },
  'return.closed': {
    mails: ['returnClosed'],
    due: { always: 'a statement once closed stays closed: the person is owed the word of its end' },
    send: (args, log) => sendReturnClosedEmail(args[0] as number, log, (args[1] ?? {}) as any),
  },
  'return.refund_failed': {
    mails: ['returnRefundFailed'],
    due: { always: MONEY_MOVED },
    send: (args, log) =>
      sendReturnRefundFailedEmail(args[0] as number, args[1] as number[], log, args[2] === true),
  },
  'return.received': {
    mails: ['returnReceived'],
    due: {
      always:
        'the confirmation of a statement is owed by law on a durable medium whatever became of it',
    },
    send: (args, log) =>
      sendReturnReceivedEmail(args[0] as number, log, args[1] as ReturnReceivedTo | undefined),
  },
  'return.by_shop': {
    mails: ['returnByShop'],
    due: { always: STATEMENT_STEP },
    send: (args, log) => sendReturnByShopEmail(args[0] as number, log),
  },
  'return.reimbursed': {
    mails: ['returnReimbursed'],
    due: { always: MONEY_MOVED },
    send: (args, log) =>
      sendReturnReimbursedEmail(
        args[0] as number,
        log,
        (args[1] ?? undefined) as string | undefined,
      ),
  },
  'return.accepted': {
    mails: ['returnAccepted'],
    due: { always: STATEMENT_STEP },
    send: (args, log) => sendReturnAcceptedEmail(args[0] as number, log),
  },
  'return.changed': {
    mails: ['returnChanged'],
    due: { always: STATEMENT_STEP },
    send: (args, log) => sendReturnChangedEmail(args[0] as number, log),
  },
  'return.sent_back': {
    mails: ['returnSentBack'],
    due: { always: 'the goods went back to the buyer: the buyer is owed the word of the parcel' },
    send: (args, log) => sendReturnSentBackEmail(args[0] as number, args[1] as number, log),
  },
  'return.split': {
    mails: ['returnSplit'],
    due: { always: STATEMENT_STEP },
    send: (args, log) => sendReturnSplitEmail(args[0] as number, log),
  },
  'order.receipt': {
    mails: ['orderReceipt'],
    due: { always: 'a receipt made is a document of the sale the buyer keeps whatever came after' },
    send: (args, log) => sendReceiptEmail(args[0] as any, log),
  },
  // a notice of a pickup ready (the reminder is tried again by the pass of the pickups): the system
  // refuses the pickup unless it is collected
  'order.notice': {
    mails: ['orderNotice.pickup_ready'],
    due: (args) => pickupWaits(args[0] as number),
    send: async (args, log) => {
      await sendOrderNoticeEmail(args[0] as number, args[1] as OrderNoticeKind, log);
    },
  },
  'user.blocked': {
    mails: ['accountBlocked'],
    due: (args) => stillBlocked(args[0]),
    send: (args, log) => sendAccountBlockedEmail(args[0] as number, log),
  },
  'user.deleted': {
    mails: ['accountDeleted'],
    due: {
      always: 'a deletion is not undone: the mail carries the address of the account it was',
    },
    send: (args, log) => sendAccountDeletedEmail(args[0] as any, log),
  },
  'user.password_changed': {
    mails: ['passwordChanged'],
    due: async (args) => !(await accountGone(args[0])),
    send: (args, log) => sendPasswordChangedEmail(args[0] as any, log),
  },
  'user.two_factor': {
    mails: ['twoFactorNotice'],
    due: async (args) => !(await accountGone(args[0])),
    send: (args, log) => sendTwoFactorNoticeEmail(args[0] as any, log),
  },
  'user.email_changed': {
    mails: ['emailChange'],
    due: {
      sender:
        'resendEmailChanged sends only while the link to undo the change is open and the account lives',
    },
    send: (args, log) => resendEmailChanged(args[0] as number, log),
  },
};

// one pass: at most `limit` mails; how many went
export async function retryMoneyMails(
  log: PaymentRefundMailLogger,
  limit = 20,
  now = Date.now(),
): Promise<number> {
  let sent = 0;
  for (const retry of await takeDueMailRetries(limit, now)) {
    const known = RETRIES[retry.kind];
    if (!known) {
      log.error({ kind: retry.kind }, 'a mail of a kind no sender knows was dropped');
      await forgetMailRetry(retry);
      continue;
    }
    // the sender logs its own failure and queues the mail again; one that throws failed the try
    // and queued nothing: the pass queues it again, the other mails of the run go on. A mail no
    // longer for the person is forgotten without a try
    let failed = false;
    let threw = false;
    try {
      if (typeof known.due === 'function' && !(await known.due(retry.args))) {
        await forgetMailRetry(retry);
        continue;
      }
      await known.send(retry.args, {
        error: (obj, msg) => {
          failed = true;
          log.error(obj, msg);
        },
        warn: (obj, msg) => log.warn(obj, msg),
      });
    } catch (err) {
      failed = true;
      threw = true;
      log.error({ ...failureOf(err), kind: retry.kind }, 'a mail tried again failed');
    }
    if (!failed) {
      await forgetMailRetry(retry);
      sent += 1;
    } else if (threw) {
      await queueDutyMail(
        { kind: retry.kind, args: retry.args },
        { entityType: 'other', entityId: null },
        log,
      );
    } else if (!(await queuedAgain(retry))) {
      // the sender ran to its end and queued it under another key (the confirmation of a statement
      // for one of its two people) or chose not to send it: this entry has nothing left to send
      await forgetMailRetry(retry);
    }
  }
  return sent;
}
