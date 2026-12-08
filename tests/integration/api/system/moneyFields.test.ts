import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { startApp, stopApp } from '../../../helpers/app.js';
import {
  MONEY_FORM_ROUTES,
  isShopMoneyIn,
  moneyFieldsOf,
  operationsOf,
  reachesAdmin,
  type MoneyDocument,
} from '../../../helpers/moneyFields.js';

// The guard of the right of the money (CLAUDE.md, "the right of the money"): an admin without it sees
// a number only when the buyer sees that very number, and writes no sum. Every field of money in the
// swagger document carries the kind of its money (x-money: shop, the money of the shop; buyer, what
// the buyer sees; carrierQuote, the prices of the carriers an admin picks a parcel by; none, a number
// with the name of money that is none, a count), so a new field cannot slip by: a field with a name
// of money and no mark, a route that takes money of the shop with no guard that counts it, and an
// answer with money of the shop that does not say it is null without the right fail here

let app: FastifyInstance;
let doc: MoneyDocument;

beforeAll(async () => {
  app = await startApp();
  doc = app.swagger() as unknown as MoneyDocument;
});

afterAll(async () => {
  await stopApp();
});

describe('the fields of money in the swagger document', () => {
  it('carry the kind of their money', () => {
    const unmarked = moneyFieldsOf(doc)
      .filter((field) => field.kind === undefined)
      .map((field) => `${field.operation} ${field.where} ${field.path}`);

    expect(unmarked).toEqual([]);
  });

  it('carry a kind the guard knows', () => {
    const wrong = moneyFieldsOf(doc)
      .filter(
        (field) =>
          field.kind !== undefined &&
          !['shop', 'buyer', 'carrierQuote', 'none'].includes(field.kind),
      )
      .map((field) => `${field.operation} ${field.where} ${field.path}: ${field.kind}`);

    expect(wrong).toEqual([]);
  });

  it('of the shop are taken only by a route whose guard counts them', () => {
    const unguarded = moneyFieldsOf(doc)
      .filter((field) => field.kind === 'shop' && field.where !== 'response')
      .filter((field) => {
        const operation = operationsOf(doc).find((one) => one.name === field.operation)!;
        if (!reachesAdmin(operation.operation)) return false;
        const guard = operation.operation['x-money-guard'];
        if (guard === 'all') return false;
        // a filter by money of the shop would tell an admin without the right what it is hidden from
        if (field.where === 'query') return true;
        if (field.form) return !MONEY_FORM_ROUTES.includes(field.operation);
        // the guard counts the field, or a field that holds it (a sale and its amount)
        const names = field.path.replaceAll('[]', '').split('.');
        return !names.some((name) => (guard ?? []).includes(name));
      })
      .map((field) => `${field.operation} ${field.path}`);

    expect(unguarded).toEqual([]);
  });

  it('of the shop in an answer an admin without the right gets say they are null then', () => {
    const unsaid = moneyFieldsOf(doc)
      .filter((field) => field.where === 'response')
      .filter((field) => {
        const operation = operationsOf(doc).find((one) => one.name === field.operation)!;
        return (
          reachesAdmin(operation.operation) &&
          operation.operation['x-money-guard'] !== 'all' &&
          isShopMoneyIn(field, operation.operation)
        );
      })
      .filter((field) => !field.saysHidden)
      .map((field) => `${field.operation} ${field.path}`);

    expect(unsaid).toEqual([]);
  });
});
