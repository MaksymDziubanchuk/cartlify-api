import { taxDocumentNumberOf } from '@helpers/taxDocumentNumber.js';
import { tx } from '@db/client.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { setUserContext } from '@db/dbContext.service.js';
import { variantNamesOf } from '@db/variantNames.helper.js';
import { asTexts, textIn } from '@helpers/texts.js';
import {
  newsletterSubscriptionsOf,
  type ExportedNewsletterSubscription,
} from './helpers/exportNewsletter.helper.js';
import { exportedOrderOf, isCart, readExportOrders } from './helpers/exportOrders.helper.js';
import { InternalError, isAppError, NotFoundError } from '@utils/errors.js';

import type { Role } from 'types/user.js';

// the person whose data it is, and who asks: the person themselves, or root on a request that came
// by other means (the person is checked outside the app)
export type ExportPersonDto = {
  subjectId: number;
  actorId: number;
  actorRole: Role;
  // the request came by the route of root: the journal of the admins names it
  audit: boolean;
};

export type ExportPersonResponseDto = {
  exportedAt: Date;
  profile: Record<string, unknown>;
  orders: Record<string, unknown>[];
  favorites: Record<string, unknown>[];
  reviews: Record<string, unknown>[];
  reviewVotes: Record<string, unknown>[];
  chats: Record<string, unknown>[];
  accountLog: Record<string, unknown>[];
  sessions: Record<string, unknown>[];
  // the second step of the login of an admin or root: when it was set up and the browsers trusted
  // (the name, the dates); never the secret or the codes. Null for an account without it
  twoFactor: { enabledAt: Date; devices: Record<string, unknown>[] } | null;
  legalAcceptances: Record<string, unknown>[];
  // the subscriptions to the newsletter the address of the account has had, with their journal
  newsletterSubscriptions: ExportedNewsletterSubscription[];
  // every movement of the money of the person, the oldest first (the money journal)
  money: Record<string, unknown>[];
  // the tax documents of the orders of the person: which, the number, when, the sum, the copy of
  // the buyer
  taxDocuments: Record<string, unknown>[];
};

// everything the shop keeps of the person, read with the rights of whoever asks (rls shows a person
// their own rows only, root all): the profile, the orders with what they held, where they went and
// the statements of return made on them, the favorites, the reviews and votes, the chats with their
// messages, the account log (the logins and what happened to the access), the open sessions, the consents to the terms and the contract, the
// subscriptions to the newsletter on the address of the account with their journal (the fields
// are agreed by name, see exportNewsletter.helper.ts), and every movement of the money of the
// person (the money journal: what it was, its part, the sum, the currency, the time, the state and
// the number the bank gives to follow a refund), and the tax documents of the orders (which, the
// number, when, the sum and the copy of the buyer; the seller, the lines and the answer of a fiscal
// service are the shop's). The money of a statement comes from its lines of
// the money journal: the share of the delivery and the deduction for the way back a row carries,
// when its money went back, the way root sent it outside the app (the way back given back is a line
// of the money journal of the person, part way_back).
// What is no data of the person stays out: the hash of the password, the id of the provider
// account, the ids of payments and of files, what a send or a parcel back cost the shop, and of a
// statement of return what became of the goods, the ids of the provider, the keys of the requests,
// the meta of the money journal and who of the admins did what, and the notes root wrote (they may
// name others) but the one of money sent outside the app. What the cleanups of the retention terms
// have emptied is not given. A request by the route of root leaves a line in the journal of the
// admins
export async function exportPerson({
  subjectId: userId,
  actorId,
  actorRole,
  audit,
}: ExportPersonDto): Promise<ExportPersonResponseDto> {
  try {
    return await tx(async (tx) => {
      await setUserContext(tx, { userId: actorId, role: actorRole });

      const row = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          name: true,
          locale: true,
          phone: true,
          avatarUrl: true,
          role: true,
          authProvider: true,
          isVerified: true,
          createdAt: true,
          updatedAt: true,
          deletedAt: true,
          // a block of the account is data about the person: when, the reason of the list and the
          // words root wrote to them (they got the same in the mail of the block)
          blockedAt: true,
          blockReason: true,
          blockNote: true,
        },
      });
      if (!row) throw new NotFoundError('USER_NOT_FOUND');
      // the mark of the deletion decides what the newsletter has to say; it is no field of the profile
      const { deletedAt, ...profile } = row;

      const orders = await readExportOrders(tx, userId, profile.email);

      const favorites = await tx.favorite.findMany({
        where: { userId },
        orderBy: { id: 'asc' },
        select: {
          productId: true,
          variantId: true,
          createdAt: true,
          product: { select: { name: true } },
        },
      });

      const reviews = await tx.review.findMany({
        where: { userId },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          productId: true,
          rating: true,
          comment: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      const reviewVotes = await tx.reviewVote.findMany({
        where: { userId },
        orderBy: { id: 'asc' },
        select: { reviewId: true, action: true, createdAt: true },
      });

      const chats = await tx.chatThread.findMany({
        where: { userId },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          type: true,
          status: true,
          createdAt: true,
          messages: {
            orderBy: { id: 'asc' },
            select: { senderType: true, content: true, createdAt: true },
          },
        },
      });

      const accountLog = await tx.accountLog.findMany({
        where: { userId },
        orderBy: { id: 'desc' },
        select: { createdAt: true, ipAddress: true, userAgent: true, event: true, meta: true },
      });

      const sessions = await tx.userToken.findMany({
        where: { userId, type: 'REFRESH_TOKEN', usedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { id: 'desc' },
        select: { userAgent: true, createdAt: true, expiresAt: true },
      });

      const twoFactor = await tx.userTwoFactor.findUnique({
        where: { userId },
        select: { enabledAt: true, trustedDevices: true },
      });

      const legalAcceptances = await tx.legalAcceptance.findMany({
        where: { userId },
        orderBy: { id: 'asc' },
        select: {
          documentId: true,
          orderId: true,
          ip: true,
          userAgent: true,
          event: true,
          locale: true,
          createdAt: true,
          document: { select: { kind: true, version: true, title: true } },
        },
      });

      // every movement of the money of the person: what a send or a parcel back cost the shop is
      // not theirs; the keys, the ids of the provider, the meta, the notes and the actors stay out
      const money = await tx.moneyLog.findMany({
        where: { userId, purpose: { not: 'shipping' } },
        orderBy: { id: 'asc' },
        select: {
          orderId: true,
          event: true,
          part: true,
          amount: true,
          currency: true,
          createdAt: true,
          state: true,
          bankReference: true,
        },
      });

      // the tax documents of the orders of the person, with the copy of the buyer they keep (emptied
      // when its term ended); the seller, the lines and a receipt's answer are the shop's
      // the invoices and the credit notes: a receipt is the record of the shop at the fiscal service
      const taxDocuments = await tx.taxDocument.findMany({
        where: { order: { userId }, kind: { in: ['invoice', 'credit_note'] } },
        orderBy: { id: 'asc' },
        select: {
          orderId: true,
          kind: true,
          series: true,
          number: true,
          createdAt: true,
          gross: true,
          currency: true,
          buyer: true,
        },
      });

      // the subscriptions on the address of the account, read last of the person's tables
      const newsletterSubscriptions = await newsletterSubscriptionsOf(tx, {
        subjectId: userId,
        actorId,
        actorRole,
        isVerified: profile.isVerified,
        isDeleted: deletedAt !== null,
      });

      // a person's data given on the request of root: the journal of the admins names it
      if (audit) {
        await writeAdminAuditLog(tx, {
          actorId,
          actorRole,
          entityType: 'user',
          entityId: userId,
          action: 'OTHER',
          event: 'user.export',
          changes: [{ field: 'event', old: null, new: 'export' }],
        });
      }

      // the names the variants have now: a cart and the favorites show them
      const liveNames = await variantNamesOf(tx, [
        ...orders
          .filter((order) => isCart(order.status))
          .flatMap((order) => order.items.map((item) => item.variantId)),
        ...favorites.map((favorite) => favorite.variantId),
      ]);

      return {
        exportedAt: new Date(),
        profile,
        orders: orders.map((order) => exportedOrderOf(order, liveNames)),
        // a favorite is a variant of a product: both ids and the name of the variant
        favorites: favorites.map(({ product, ...favorite }) => ({
          ...favorite,
          name: liveNames.get(favorite.variantId)?.name ?? product.name,
        })),
        reviews,
        reviewVotes,
        chats,
        accountLog,
        sessions: sessions.map((session) => ({
          device: session.userAgent,
          lastUsedAt: session.createdAt,
          expiresAt: session.expiresAt,
        })),
        twoFactor: twoFactor
          ? {
              enabledAt: twoFactor.enabledAt,
              devices: (twoFactor.trustedDevices as Record<string, unknown>[]).map((device) => ({
                label: device.label,
                createdAt: device.createdAt,
                lastUsedAt: device.lastUsedAt,
                expiresAt: device.expiresAt,
              })),
            }
          : null,
        legalAcceptances: legalAcceptances.map(({ document, ...consent }) => ({
          documentId: consent.documentId,
          kind: document.kind,
          version: document.version,
          // the title in the language the person was shown the version in
          title: textIn(asTexts(document.title), consent.locale ?? '') ?? '',
          locale: consent.locale,
          orderId: consent.orderId,
          ip: consent.ip,
          userAgent: consent.userAgent,
          event: consent.event,
          createdAt: consent.createdAt,
        })),
        newsletterSubscriptions,
        money: money.map(({ amount, createdAt, ...line }) => ({
          ...line,
          amount: amount.toString(),
          createdAt: createdAt.toISOString(),
        })),
        taxDocuments: taxDocuments.map(({ series, number, gross, createdAt, ...document }) => ({
          ...document,
          number: taxDocumentNumberOf(series, number),
          createdAt: createdAt.toISOString(),
          gross: gross.toString(),
        })),
      };
    });
  } catch (err) {
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'USERS_EXPORT_UNEXPECTED' }, err);
  }
}
