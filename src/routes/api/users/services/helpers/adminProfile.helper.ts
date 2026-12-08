import type { Prisma } from '@prisma/client';

import { BadRequestError } from '@utils/errors.js';
import { requestText } from '@helpers/texts.js';
import type { ConsentKind } from 'types/dto/legal.dto.js';
import type { AdminProfileListsDto } from 'types/dto/users.dto.js';

// what an admin asks for on the profile of a user (GET /api/users/:userId): the lists the
// checkboxes of the page give in include, and the period the lists cover

export const PROFILE_LISTS = [
  'orders',
  'reviews',
  'favorites',
  'votes',
  'accountLog',
  'consents',
] as const;

export type ProfileList = (typeof PROFILE_LISTS)[number];

// the period when the admin gives no date, and the longest one: a longer one would put
// thousands of records into one answer
export const PROFILE_PERIOD_DEFAULT_DAYS = 30;
export const PROFILE_PERIOD_MAX_DAYS = 60;

const DAY_MS = 86_400_000;

const isProfileList = (name: string): name is ProfileList =>
  (PROFILE_LISTS as readonly string[]).includes(name);

// the checked lists once each, in the order they come; the schema of the route lets only the
// known names through, an unknown one is left out here as well
export function parseProfileLists(include: string | undefined): ProfileList[] {
  if (!include) return [];

  return [...new Set(include.split(','))].filter(isProfileList);
}

function toDate(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new BadRequestError('PROFILE_PERIOD_INVALID');
  return date;
}

// to is now unless it comes, from is 30 days before to unless it comes; any dates, but at most
// 60 days between them
export function resolveProfilePeriod(
  query: { from?: string | undefined; to?: string | undefined },
  now: Date = new Date(),
): { from: Date; to: Date } {
  const to = query.to ? toDate(query.to) : now;
  const from = query.from
    ? toDate(query.from)
    : new Date(to.getTime() - PROFILE_PERIOD_DEFAULT_DAYS * DAY_MS);

  if (from.getTime() > to.getTime()) throw new BadRequestError('PROFILE_PERIOD_INVALID');

  if (to.getTime() - from.getTime() > PROFILE_PERIOD_MAX_DAYS * DAY_MS) {
    throw new BadRequestError('PROFILE_PERIOD_TOO_LONG', { maxDays: PROFILE_PERIOD_MAX_DAYS });
  }

  return { from, to };
}

// the records of the user the admin asked for, created in the period, newest first; read under
// the admin context, rls lets an admin read every one of them. to null: no "to" came, every record
// after from up to the last one written (the database dates them by its own clock, at times a
// moment ahead of the clock of the app)
export async function loadProfileLists(
  tx: Prisma.TransactionClient,
  userId: number,
  lists: ProfileList[],
  period: { from: Date; to: Date | null; seesMoney: boolean },
): Promise<Partial<AdminProfileListsDto>> {
  const createdAt = period.to ? { gte: period.from, lte: period.to } : { gte: period.from };
  const newestFirst = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
  const result: Partial<AdminProfileListsDto> = {};

  for (const list of lists) {
    switch (list) {
      case 'orders': {
        const orders = await tx.order.findMany({
          where: { userId, createdAt },
          orderBy: newestFirst,
          select: {
            id: true,
            status: true,
            returnStatus: true,
            total: true,
            createdAt: true,
            updatedAt: true,
          },
        });
        // the total of each order: a sum over the orders of the person, money of the shop
        result.orders = orders.map((order) => ({
          ...order,
          total: period.seesMoney ? order.total.toNumber() : null,
        }));
        break;
      }
      case 'reviews':
        result.reviews = await tx.review.findMany({
          where: { userId, createdAt },
          orderBy: newestFirst,
          select: {
            id: true,
            productId: true,
            rating: true,
            comment: true,
            upVotes: true,
            downVotes: true,
            createdAt: true,
            updatedAt: true,
          },
        });
        break;
      case 'favorites':
        result.favorites = await tx.favorite.findMany({
          where: { userId, createdAt },
          orderBy: newestFirst,
          select: { id: true, productId: true, variantId: true, createdAt: true },
        });
        break;
      case 'votes': {
        const votes = await tx.reviewVote.findMany({
          where: { userId, createdAt },
          orderBy: newestFirst,
          select: { id: true, reviewId: true, action: true, createdAt: true },
        });
        result.votes = votes.map((vote) => ({
          ...vote,
          action: vote.action === 'UP' ? ('up' as const) : ('down' as const),
        }));
        break;
      }
      case 'accountLog':
        result.accountLog = await tx.accountLog.findMany({
          where: { userId, createdAt },
          orderBy: newestFirst,
          select: { id: true, createdAt: true, ipAddress: true, userAgent: true, event: true },
        });
        break;
      // the versions of the terms and of the contract the user accepted (orderId null) and the
      // ones each order was confirmed with; the text of a version is GET /api/legal/documents/:id
      case 'consents': {
        const consents = await tx.legalAcceptance.findMany({
          where: { userId, createdAt },
          orderBy: newestFirst,
          select: {
            id: true,
            documentId: true,
            orderId: true,
            ip: true,
            userAgent: true,
            event: true,
            createdAt: true,
            document: { select: { kind: true, version: true, title: true } },
          },
        });
        result.consents = consents.map(({ document: raw, ...consent }) => {
          const document = { ...raw, title: requestText(raw.title) ?? '' };
          return {
            id: consent.id,
            documentId: consent.documentId,
            // a consent is only ever given to the terms or to the contract (db/05)
            kind: document.kind as ConsentKind,
            version: document.version,
            title: document.title,
            orderId: consent.orderId,
            ip: consent.ip,
            userAgent: consent.userAgent,
            event: consent.event,
            createdAt: consent.createdAt,
          };
        });
        break;
      }
    }
  }

  return result;
}
