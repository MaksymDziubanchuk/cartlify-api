import { Prisma } from '@prisma/client';

import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { getPgMessage, tx } from '@db/client.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { requireSiteDomain } from '@helpers/siteDomain.js';
import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';
import {
  withdrawalEndsOf,
  withdrawalOpenOf,
} from '@routes/api/orders/services/helpers/withdrawal.helper.js';
import { isRedisReady } from '@redis/client.js';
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
  log: AccountDeletionLogger;
};

type OpenOrder = {
  id: number;
  status: 'waiting' | 'paid' | 'shipped';
  total: Prisma.Decimal;
  // how it goes to the buyer
  delivery: { method: 'manual' | 'pickup' | 'carrier' } | null;
  items: {
    quantity: number;
    productName: string | null;
    variantId: number;
    product: { name: string };
  }[];
};

// why an order is listed before the account goes: it waits for payment (it is cancelled), it is paid
// or on its way (it lives on), the buyer may still withdraw from it (the delivered one inside its
// period), a statement of withdrawal or return is open for it. A statement and an order live on
// without the account: the buyer reaches them through the mails and the public form of withdrawal
export type OpenOrderReason = 'PAYMENT_WAITING' | 'IN_PROGRESS' | 'WITHDRAWAL_OPEN' | 'RETURN_OPEN';

type ErasedAccount = {
  email: string;
  name: string | null;
  publicId: string | null;
  // read before the row is emptied: the column itself is wiped by the update below
  locale: string | null;
  // how many subscriptions to the newsletter the deletion ended; the mail says so when it is not 0
  newsletterEnded: number;
  open: OpenOrder[];
};

const itemsOf = (order: OpenOrder): AccountDeletedItem[] =>
  // the open orders are confirmed: each item has the name of its variant it was confirmed with
  order.items.map((item) => ({
    name: itemNameOf(item),
    quantity: item.quantity,
  }));

// the address a deleted account gets: on the domain of the site, so a mail that still goes to it
// never leaves for a domain of someone else; the old address stays readable in it, cut and
// made safe for the email format
function deletedEmailOf(userId: number, email: string, domain: string): string {
  const previous = email
    .toLowerCase()
    .replace(/@/g, '_at_')
    .replace(/[^a-z0-9_]+/g, '_')
    .slice(0, 32);

  return `deleted+${userId}+${previous}@${domain}`;
}

// everything in the database in one transaction. A waiting order goes back to the cart through
// the system function, then the carts are deleted; paid and shipped orders, favorites, reviews,
// chat messages and login logs stay. The row stays too (orders keep pointing at it), emptied of
// everything personal; the role stays, so a deleted admin is still seen as one
async function eraseAccount(
  { userId, systemActorId, confirmOpenOrders }: DeleteAccountArgs,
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
        }[]
      >`
        select id, email, name, "publicId" as "publicId", locale, "deletedAt" as "deletedAt"
        from cartlify.users
        where id = ${userId}::int
        for update
      `;
      const user = users[0];
      // a deleted account is no account: a second click would empty the row once more and mail
      // the person again
      if (!user || user.deletedAt) throw new NotFoundError('USER_NOT_FOUND');

      // the orders the person has to know about before the account goes
      const open = (await db.order.findMany({
        where: {
          userId,
          OR: [{ status: 'waiting', confirmed: true }, { status: { in: ['paid', 'shipped'] } }],
        },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          status: true,
          total: true,
          delivery: { select: { method: true } },
          items: {
            orderBy: { id: 'asc' },
            select: {
              quantity: true,
              productName: true,
              variantId: true,
              product: { select: { name: true } },
            },
          },
        },
      })) as OpenOrder[];

      // the orders that are not open but still count: a delivered one the buyer may withdraw from,
      // and any one with a statement open. One query each, in turn
      const delivered = await db.order.findMany({
        where: { userId, status: 'delivered' },
        select: { id: true, deliveredAt: true, withdrawalDays: true },
      });
      const ends = await withdrawalEndsOf(db, delivered);
      const withdrawable = new Set(
        delivered
          .filter((order) => withdrawalOpenOf('delivered', ends.get(order.id), Date.now()))
          .map((order) => order.id),
      );
      const stated = new Set(
        (
          await db.orderReturn.findMany({
            where: { closedAt: null, order: { userId } },
            select: { orderId: true },
          })
        ).map((row) => row.orderId),
      );

      const openIds = new Set(open.map((order) => order.id));
      const alsoIds = [...new Set([...withdrawable, ...stated])].filter((id) => !openIds.has(id));
      const also = alsoIds.length
        ? await db.order.findMany({
            where: { id: { in: alsoIds } },
            select: { id: true, status: true, total: true },
          })
        : [];

      const reasonsOf = (id: number, status: string): OpenOrderReason[] => [
        ...(status === 'waiting' ? (['PAYMENT_WAITING'] as const) : []),
        ...(status === 'paid' || status === 'shipped' ? (['IN_PROGRESS'] as const) : []),
        ...(withdrawable.has(id) ? (['WITHDRAWAL_OPEN'] as const) : []),
        ...(stated.has(id) ? (['RETURN_OPEN'] as const) : []),
      ];

      const listed = [...open, ...also]
        .sort((a, b) => a.id - b.id)
        .map((order) => ({
          orderId: order.id,
          status: order.status,
          total: order.total.toString(),
          reasons: reasonsOf(order.id, order.status),
        }));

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
      await db.chatThread.updateMany({
        where: { userId, status: 'open' },
        data: {
          status: 'closed',
          closedAt: new Date(),
          unreadCount: 0,
          adminRequestedAt: null,
          adminUnreadSince: null,
        },
      });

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

      // empty the row of everything personal; the name Guest is what reviews and chats show
      // for the account, deletedAt is what marks it deleted
      const deletedAt = new Date();
      await db.user.update({
        where: { id: userId },
        data: {
          email: deletedEmailOf(userId, user.email, domain),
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
        },
        select: { id: true },
      });

      // the lines of the account log take the email the account has now; the rest of the log stays
      // as it is
      await db.$executeRaw`select cartlify.anonymize_account_log(${userId}::int)`;
      // the avatar, the words of its reviews taken down and the notes on its chats in the admin log;
      // the lines of its orders and statements follow the terms of the privacy policy
      await db.$executeRaw`select cartlify.anonymize_admin_audit_person(${userId}::int)`;

      // a text an admin searched in a list that found the account may be its email or phone: it goes
      // from the access log, who saw the account stays
      await db.$executeRaw`select cartlify.anonymize_person_access_search(${userId}::int)`;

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
          changes: [{ field: 'deletedAt', old: null, new: deletedAt.toISOString() }],
        });
      }

      return {
        email: user.email,
        name: user.name,
        publicId: user.publicId,
        locale: user.locale,
        newsletterEnded: ended,
        open,
      };
    },
    {
      maxRetries: 3,
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 1500,
    },
  );
}

// the payment page of a cancelled order is closed by the provider that opened it, and its answer
// tells what happened to the money. Nothing here can undo the deletion: a failure is logged and
// the payment is unknown
export async function closeCheckoutOf(
  orderId: number,
  log: AccountDeletionLogger,
): Promise<CancelledOrderPayment> {
  // the link from the order to its payment page lives in redis
  if (!isRedisReady()) return 'unknown';

  try {
    // the reservation timer has nothing to release any more
    await cancelOrderReservationExpiry(orderId);

    // no page was opened for the order, or redis lost the link: nothing can be said for sure
    const page = await getOrderPaymentPageLink(orderId);
    if (!page) return 'unknown';

    const closed = await getPaymentProvider(page.provider).closePaymentPage(page.pageId);

    if (closed.state === 'closed') {
      await deleteOrderPaymentPageLink(orderId);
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
