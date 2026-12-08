import { Prisma } from '@prisma/client';

import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { getPgMessage, tx } from '@db/client.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { blockedEmailHashOf } from '@helpers/blockedEmail.js';
import { deletedEmailOf } from '@helpers/deletedEmail.js';
import { requireSiteDomain } from '@helpers/siteDomain.js';
import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';
import { chatWsBroadcaster } from '@routes/api/chat/ws/chatWs.broadcaster.js';
import { chatWsConnectionManager } from '@routes/api/chat/ws/chatWs.connectionManager.js';
import { isRedisReady } from '@redis/client.js';
import { forgetMailsOfAccount } from '@redis/mailRetries.js';
import { ConflictError, InternalError, NotFoundError, isAppError } from '@utils/errors.js';
import { fileStorage, isOwnFile } from '@providers/files/index.js';
import {
  cancelOrderReservationExpiry,
  deleteOrderPaymentPageLink,
  getOrderPaymentPageLink,
} from '@routes/api/orders/services/helpers/orderTimeoutQueue.helper.js';
import { getPaymentProvider } from '@providers/payments/index.js';
import type {
  AccountDeletedCancelled,
  AccountDeletedDelivery,
  AccountDeletedItem,
  CancelledOrderPayment,
} from '@services/email/templates/users/accountDeleted.template.js';

import {
  sendAccountDeletedEmail,
  type AccountDeletionLogger,
} from './accountDeletedEmail.helper.js';
import { readOpenOrders, type OpenOrder } from './openOrders.helper.js';

export type { AccountDeletionLogger };

// the name a deleted account keeps, the one reviews and chats show for it
export const DELETED_USER_NAME = 'Guest';

export type DeleteAccountArgs = {
  userId: number;
  // the id of the root context the transaction runs in: the root who deletes, or the user
  // deleting their own account (the server then acts as the system for them)
  systemActorId: number;
  // false refuses with ACCOUNT_HAS_OPEN_ORDERS while the account has an order that lives on after
  // it and that the person should know of (see OpenOrderReason); a root deletes without asking
  confirmOpenOrders: boolean;
  // the person chose to take their reviews with the account (the ratings are counted again)
  deleteReviews?: boolean;
  log: AccountDeletionLogger;
};

type ErasedAccount = {
  email: string;
  name: string | null;
  publicId: string | null;
  // read before the row is emptied: the column itself is wiped by the update below
  locale: string | null;
  // how many subscriptions to the newsletter the deletion ended; the mail says so when it is not 0
  newsletterEnded: number;
  open: OpenOrder[];
  // the chats the deletion closed: their sockets hear it after the commit
  closedChats: { id: string; closedAt: Date | null }[];
};

const itemsOf = (order: OpenOrder): AccountDeletedItem[] =>
  // the open orders are confirmed: each item has the name of its variant it was confirmed with
  order.items.map((item) => ({
    name: itemNameOf(item),
    quantity: item.quantity,
  }));

// everything in the database in one transaction. A waiting order goes back to the cart through
// the system function, then the carts are deleted; paid and shipped orders, favorites, reviews,
// chat messages and login logs stay. The row stays too (orders keep pointing at it), emptied of
// everything personal; the role stays, so a deleted admin is still seen as one
async function eraseAccount(
  { userId, systemActorId, confirmOpenOrders, deleteReviews }: DeleteAccountArgs,
  domain: string,
): Promise<ErasedAccount> {
  return tx(
    async (db) => {
      // root context: it reads and locks the row of any user, and only root may change an email
      await setUserContext(db, { userId: systemActorId, role: 'ROOT' });
      await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

      const users = await db.$queryRaw<
        {
          id: number;
          email: string;
          name: string | null;
          publicId: string | null;
          locale: string | null;
          deletedAt: Date | null;
          role: string;
          blocked: boolean;
        }[]
      >`
        select id, email, name, "publicId" as "publicId", locale, "deletedAt" as "deletedAt", role,
          "blockedAt" is not null as blocked
        from cartlify.users
        where id = ${userId}::int
        for update
      `;
      const user = users[0];
      // a deleted account is no account: a second click would empty the row once more and mail
      // the person again
      if (!user || user.deletedAt) throw new NotFoundError('USER_NOT_FOUND');

      // root has no one above: a root is removed only by the owner of the database, by hand, and
      // the rights of the database keep the second step of a root from any other root
      if (user.role === 'ROOT') throw new ConflictError('USER_IS_ROOT');

      const { open, listed } = await readOpenOrders(db, userId);
      if (listed.length && !confirmOpenOrders) {
        throw new ConflictError('ACCOUNT_HAS_OPEN_ORDERS', { orders: listed });
      }

      // a waiting order gives its reserved stock back and returns to the cart; the system function
      // serves only the system context (admin without an id), not a signed-in root. A payment
      // that got in first stops it, see below
      if (open.some((order) => order.status === 'waiting')) await setAdminContext(db);
      for (const order of open) {
        if (order.status === 'waiting') {
          await db.$executeRaw`select cartlify.unconfirm_order(${order.id}::int)`;
        }
      }

      // the carts and the orders just sent back to the cart go with their items:
      // only the owner deletes an order that is not confirmed
      await setUserContext(db, { userId, role: 'USER' });
      await db.order.deleteMany({ where: { userId, confirmed: false } });

      await setUserContext(db, { userId: systemActorId, role: 'ROOT' });

      // open chats leave the admin queue, the messages stay; a chat closed with its account has a
      // time and no outcome (no one closed it)
      const closedChats = await db.chatThread.updateManyAndReturn({
        where: { userId, status: 'open' },
        data: {
          status: 'closed',
          closedAt: new Date(),
          unreadCount: 0,
          adminRequestedAt: null,
          adminUnreadSince: null,
        },
        select: { id: true, closedAt: true },
      });

      // the reviews go with the account when the person chose it; the triggers of the reviews count
      // the ratings and the popularity of the products again in the same transaction
      const reviewsDeleted = deleteReviews
        ? (await db.review.deleteMany({ where: { userId } })).count
        : 0;

      // every session ends, and the second step of the login of an admin with it (the secret, the
      // codes, the trusted browsers): the row of a deleted account stays, nothing cascades
      await db.userToken.deleteMany({ where: { userId } });
      await db.userTwoFactor.deleteMany({ where: { userId } });

      // what is in force on the address ends with the account: the subscription of the account and
      // the one of the form. It has to run before the address below is made anonymous, because the
      // function finds the subscriptions by the address the account has now. The context is the
      // one of root (root for another account, the person for their own), which the function allows
      const [{ ended }] = await db.$queryRaw<{ ended: number }[]>`
        select cartlify.newsletter_end_for_account(${userId}::int) as ended
      `;

      const deletedAt = new Date();
      await db.user.update({
        where: { id: userId },
        data: deletedAccountRow(userId, domain, deletedAt, user),
        select: { id: true },
      });

      await anonymizeJournalsOf(db, userId);

      // the heaviest step of root keeps a line in the admin log, with nothing of the person in
      // it; the user who deletes their own account is no admin and writes none
      if (systemActorId !== userId) {
        await writeAdminAuditLog(db, {
          actorId: systemActorId,
          actorRole: 'ROOT',
          entityType: 'user',
          entityId: userId,
          action: 'OTHER',
          event: 'user.delete',
          changes: [
            { field: 'deletedAt', old: null, new: deletedAt.toISOString() },
            ...(reviewsDeleted > 0
              ? [{ field: 'reviewsDeleted', old: null, new: reviewsDeleted }]
              : []),
          ],
        });
      }

      return {
        email: user.email,
        name: user.name,
        publicId: user.publicId,
        locale: user.locale,
        newsletterEnded: ended,
        open,
        closedChats,
      };
    },
    {
      maxRetries: 3,
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 1500,
    },
  );
}

// the row of a deleted account, empty of everything personal: the name Guest is what reviews and
// chats show for the account, deletedAt is what marks it deleted. The words of root about the person
// go; a blocked account keeps that it was blocked, why (a reason of the list) and the keyed hash of
// its address, so that the address opens no new account (the term of the privacy policy empties the
// hash)
function deletedAccountRow(
  userId: number,
  domain: string,
  deletedAt: Date,
  user: { email: string; blocked: boolean },
): Prisma.UserUpdateInput {
  return {
    email: deletedEmailOf(userId, domain),
    passwordHash: null,
    authProvider: 'LOCAL',
    providerSub: null,
    isVerified: false,
    deletedAt,
    name: DELETED_USER_NAME,
    avatarUrl: null,
    publicId: null,
    locale: null,
    phone: null,
    pendingEmail: null,
    previousEmail: null,
    blockNote: null,
    ...(user.blocked ? { blockedEmailHash: blockedEmailHashOf(user.email) } : {}),
  };
}

// what the journals keep of a deleted account: the lines of the account log take the email the
// account has now (the rest of the log stays as it is); the avatar, the words of its reviews taken
// down and the notes on its chats in the admin log (the lines of its orders and statements follow
// the terms of the privacy policy); a text an admin searched in a list that found the account may be
// its email or phone: it goes from the access log, who saw the account stays
async function anonymizeJournalsOf(db: Prisma.TransactionClient, userId: number): Promise<void> {
  await db.$executeRaw`select cartlify.anonymize_account_log(${userId}::int)`;
  await db.$executeRaw`select cartlify.anonymize_admin_audit_person(${userId}::int)`;
  await db.$executeRaw`select cartlify.anonymize_person_access_search(${userId}::int)`;
}

// the payment page of a cancelled order is closed by the provider that opened it, and its answer
// tells what happened to the money. Nothing here can undo the deletion: a failure is logged and
// the payment is unknown
export async function closeCheckoutOf(
  orderId: number,
  log: AccountDeletionLogger,
): Promise<CancelledOrderPayment> {
  try {
    // the reservation timer has nothing to release any more; it lives in Redis, and Redis not
    // there must not leave the page open: a leftover timer touches only a waiting order
    if (isRedisReady()) await cancelOrderReservationExpiry(orderId).catch(() => undefined);

    // the link of the page: Redis keeps it, and the order beside it. No page was opened for the
    // order, or both lost the link: nothing can be said for sure
    const page = await getOrderPaymentPageLink(orderId);
    if (!page) return 'unknown';

    const closed = await getPaymentProvider(page.provider).closePaymentPage(page.pageId);

    if (closed.state === 'closed') {
      // the page is closed whatever becomes of its link
      await deleteOrderPaymentPageLink(orderId).catch(() => undefined);
      return 'not_taken';
    }

    // a page that is already paid cannot be closed: the order is gone, so the payment event refunds it
    if (closed.state === 'paid') return 'refunding';

    // a payment still on its way, or a page the provider did not close
    log.warn(
      {
        err: closed.state === 'open' ? closed.cause : undefined,
        orderId,
        provider: page.provider,
        state: closed.state,
      },
      'payment page of a cancelled order was not closed',
    );
    return 'unknown';
  } catch (err) {
    log.error({ err, orderId }, 'payment page of a cancelled order was not closed');
    return 'unknown';
  }
}

// deletes an account for the root and for the user alike: the database first, in one transaction,
// then what lives outside it - the payment pages of the cancelled orders, the avatar file and the
// mail to the person. Those steps never undo the deletion, a failure is only logged
export async function deleteAccount(args: DeleteAccountArgs): Promise<void> {
  // the domain of the new address, checked before anything is changed
  const domain = requireSiteDomain();

  let erased: ErasedAccount;
  try {
    erased = await eraseAccount(args, domain);
  } catch (err) {
    // a payment or the reservation timer changed a waiting order meanwhile:
    // nothing was changed, a new try sees the order as it is now
    const message = getPgMessage(err) ?? '';
    if (message.includes('ORDER_STATUS_NOT_WAITING') || message.includes('ORDER_NOT_CONFIRMED')) {
      throw new ConflictError('ACCOUNT_ORDERS_CHANGED', undefined, err);
    }
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'ACCOUNT_DELETE_UNEXPECTED' }, err);
  }

  const { log, userId } = args;

  // the sockets of the chats that closed with the account hear it, as at any close of a chat: an
  // admin in the chat stops writing into it
  for (const chat of erased.closedChats) {
    chatWsBroadcaster.broadcastToThread(chat.id, {
      type: 'thread:closed',
      payload: { threadId: chat.id, closedAt: chat.closedAt },
    });
    chatWsConnectionManager.removeThread(chat.id);
  }
  // the chat sockets of the account close: a deleted admin hears no chat of a customer any more
  chatWsConnectionManager.closeActor(userId, 'SESSION_CLOSED');

  const cancelled: AccountDeletedCancelled[] = [];
  for (const order of erased.open) {
    if (order.status !== 'waiting') continue;

    cancelled.push({
      orderId: order.id,
      total: order.total.toString(),
      items: itemsOf(order),
      payment: await closeCheckoutOf(order.id, log),
    });
  }

  const deliveries: AccountDeletedDelivery[] = erased.open
    .filter(
      (order): order is OpenOrder & { status: 'paid' | 'shipped' } => order.status !== 'waiting',
    )
    .map((order) => ({
      orderId: order.id,
      status: order.status,
      pickup: order.delivery?.method === 'pickup',
      total: order.total.toString(),
      items: itemsOf(order),
    }));

  // only a file of this environment: a restored copy of prod points to the avatars of prod
  if (isOwnFile(erased.publicId)) {
    try {
      await fileStorage.deleteImage(erased.publicId);
    } catch (err) {
      log.error({ err, userId }, 'avatar of a deleted account was not removed');
    }
  }

  // the mails of the account that wait for another try go with it (they carry its address and its
  // name); the mail that tells it is deleted is the only one left (decision 3 of the fourth check).
  // Without Redis they stay: the mails of the account read it again before a try and are not sent
  // to a deleted one (moneyMailRetries.helper.ts), the log tells it
  if (!isRedisReady()) {
    log.error({ userId }, 'the queued mails of a deleted account were not taken off: no redis');
  }
  await forgetMailsOfAccount(userId).catch((err: unknown) =>
    log.error({ err, userId }, 'the queued mails of a deleted account were not taken off'),
  );

  await sendAccountDeletedEmail(
    {
      userId,
      to: erased.email,
      userName: erased.name,
      locale: mailLocaleOf(erased.locale),
      deliveries,
      cancelled,
      newsletterEnded: erased.newsletterEnded > 0,
    },
    log,
  );
}
