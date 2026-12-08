import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { CURRENCIES_WITH_THREE_DIGITS, currencyDigits } from '@config/currency.js';
import { LOCALE_CODE_PATTERN } from '@config/locales.js';
import { PUBLIC_SHOP_SETTINGS_FIELDS } from '@config/shopSettings.js';

import { startApp, stopApp } from '../../helpers/app.js';
import { inRolledBackTx } from '../../helpers/db.js';
import {
  closeSessions,
  createAttribute,
  createAttributeOption,
  createCategory,
  createProduct,
  createUser,
  createVariantValue,
  type TestUser,
} from '../../helpers/factories.js';
import { completeContentOf } from '../../helpers/newsletterCampaigns.js';
import { inSuperuserTx, type OwnerSession } from '../../helpers/ownerDb.js';

// what the database holds of the texts of several languages (docs/languages.md), and the lists that
// say the same thing in the database and in the server. *.shopwide.test.ts: the search for the texts
// without a language takes the lock every write of a text waits for, so it runs alone. Every change
// here is rolled back
let root: TestUser;
let admin: TestUser;

beforeAll(async () => {
  await startApp();
  root = await createUser({ role: 'ROOT' });
  admin = await createUser({ role: 'ADMIN' });

  // a row of each table of texts; the versions and the countries are made where they are asked for
  await createCategory();
  const product = await createProduct();
  const text = await createAttribute({ type: 'text' });
  await createVariantValue(product.variantId, text.id, { text: 'Wool' });
  await createAttributeOption((await createAttribute({ type: 'option' })).id);
});

afterAll(async () => {
  try {
    await closeSessions([root.id, admin.id]);
  } finally {
    await stopApp();
  }
});

// the columns that hold a text of several languages, "table.column"; a new one is written here, and
// the tests below then ask for its check, its guard and its branch
const TEXTS = [
  'attribute_groups.name',
  'attribute_options.name',
  'attributes.name',
  'categories.description',
  'categories.name',
  'legal_documents.content',
  'legal_documents.title',
  'products.description',
  'shop_countries.exemptionText',
  'shop_countries.taxNumberLabel',
  'variant_attribute_values.textValue',
];

// the other columns of jsonb, which hold no text the admin or root writes in languages (the name an
// order item and a line of a document keep is a copy of the names above, a campaign has a format of
// its own, and the texts of the settings are asked by the keys)
const NOT_TEXTS = [
  'account_log.meta',
  'admin_audit_log.meta',
  'legal_documents.sha256',
  'money_log.meta',
  'money_log.taxShares',
  'newsletter_campaigns.content',
  'newsletter_campaigns.productsSnapshot',
  'order_deliveries.taxLines',
  'order_items.productName',
  'orders.bouncedMails',
  'orders.fraudDecided',
  'orders.holds',
  'orders.mailsReached',
  'orders.statusMails',
  'orders.unkeptParcels',
  'person_access_log.filter',
  'person_access_log.items',
  'products.taxExceptions',
  'return_log.meta',
  'returns.bouncedMails',
  'returns.mailsReached',
  'shipment_boxes.items',
  'shop_countries.rates',
  'shop_settings.value',
  'stock_log.meta',
  'system_log.meta',
  'tax_documents.buyer',
  'tax_documents.details',
  'tax_documents.lines',
  'tax_documents.seller',
  'tax_documents.totals',
  'user_two_factor.trustedDevices',
];

const publishedTerms = async (db: OwnerSession): Promise<number> => {
  const [row] = await db.rows<{ id: number }>(
    `insert into cartlify.legal_documents (kind, title, content, "publishedById", version, sha256)
     values ('terms', '{"en": "Terms"}', '{"en": "The terms."}', $1, 1, '{}') returning id`,
    root.id,
  );
  return row!.id;
};

// a country with both of its texts: one that takes its tax, the shop registered there
const addCountry = (db: OwnerSession) =>
  db.rows(
    `insert into cartlify.shop_countries
       (country, "customsFree", rule, registered, "taxNumber", "taxNumberLabel", "taxNumberKind",
        "exportPrice", "exemptionText", "deliveryVat", rates)
     values ('QZ', false, 'recipient', true, 'QZ1', '{"en": "VAT"}', 'other',
             'same', '{"en": "Export"}', 'main', '[{"group": null, "rate": 20, "from": null}]')`,
  );

describe('every column of texts', () => {
  it('is known: a new column of jsonb is named as texts or as something else', async () => {
    const columns = await inSuperuserTx((db) =>
      db.rows<{ name: string }>(
        `select c.relname || '.' || a.attname as name
         from pg_attribute as a
         join pg_class as c on c.oid = a.attrelid and c.relkind = 'r'
         join pg_namespace as n on n.oid = c.relnamespace and n.nspname = 'cartlify'
         where a.atttypid = 'jsonb'::regtype and a.attnum > 0 and not a.attisdropped
         order by 1`,
      ),
    );

    expect(columns.map((row) => row.name)).toEqual(expect.arrayContaining(TEXTS));
    expect(columns.map((row) => row.name).filter((name) => !TEXTS.includes(name))).toEqual(
      NOT_TEXTS,
    );
  });

  it('has the check of its form', async () => {
    const checks = await inSuperuserTx((db) =>
      db.rows<{ table: string; def: string }>(
        `select conrelid::regclass::text as table, pg_get_constraintdef(oid) as def
         from pg_constraint
         where contype = 'c' and connamespace = 'cartlify'::regnamespace
           and pg_get_constraintdef(oid) ~ 'texts_(as_sent_)?valid'`,
      ),
    );
    const checked = checks.flatMap(({ table, def }) =>
      [...def.matchAll(/texts_(?:as_sent_)?valid\("?(\w+)"?/g)].map(
        (match) => `${table.replace('cartlify.', '')}.${match[1]}`,
      ),
    );

    expect([...new Set(checked)].sort()).toEqual(TEXTS);
  });

  it('has the guard of the language of the shop', async () => {
    const triggers = await inSuperuserTx((db) =>
      db.rows<{ table: string; args: string }>(
        `select t.tgrelid::regclass::text as table, encode(t.tgargs, 'escape') as args
         from pg_trigger as t
         join pg_proc as p on p.oid = t.tgfoid and p.proname = 'texts_shop_locale_guard'`,
      ),
    );
    const guarded = triggers.flatMap(({ table, args }) =>
      args
        .split('\\000')
        .filter(Boolean)
        .map((column) => `${table.replace('cartlify.', '')}.${column}`),
    );

    expect(guarded.sort()).toEqual(TEXTS);
  });

  it('is asked when the language of the shop changes', async () => {
    const [row] = await inSuperuserTx((db) =>
      db.rows<{ source: string }>(
        `select prosrc as source from pg_proc
         where oid = 'cartlify.texts_missing_locale(text)'::regprocedure`,
      ),
    );
    const branches = row!.source.split('UNION ALL');

    expect(
      TEXTS.filter((name) => {
        const [table, column] = name.split('.') as [string, string];
        const branch = branches.find((part) => new RegExp(`cartlify\\.${table}\\b`).test(part));
        return !branch || !new RegExp(`\\.("?)${column}\\1 \\? p_locale`).test(branch);
      }),
    ).toEqual([]);
  });

  it.each(TEXTS)('refuses a text without the language of the shop: %s', async (name) => {
    const [table, column] = name.split('.') as [string, string];
    const write = (text: string) =>
      `update cartlify.${table} set "${column}" = '${text}'
       where ctid = (select ctid from cartlify.${table} order by ("${column}" is null) limit 1)
       returning 1`;

    const { foreign, unset } = await inSuperuserTx(async (db) => {
      await publishedTerms(db);
      await addCountry(db);
      const foreign = await db.attempt(write('{"uk": "x"}'));

      // the language of the shop is never taken away by a write: the state before root sets one
      await db.rows('set local session_replication_role = replica');
      await db.rows(`delete from cartlify.shop_settings where key = 'shopLocale'`);
      await db.rows('set local session_replication_role = origin');
      const unset = await db.attempt(write('{"en": "y"}'));
      return { foreign, unset };
    });

    expect(foreign).toMatchObject({ ok: false, message: 'TEXT_SHOP_LOCALE_MISSING' });
    expect(unset).toMatchObject({ ok: false, message: 'SHOP_LOCALE_NOT_SET' });
  });
});

describe('cartlify.texts_missing_locale', () => {
  it('is for root alone', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as({ role: 'ADMIN', userId: admin.id });
      return db.attempt(`select * from cartlify.texts_missing_locale('eo')`);
    });

    expect(outcome).toMatchObject({ ok: false, message: 'TEXTS_FORBIDDEN' });
  });

  // no text of the tests is in Esperanto: each kind of text is named
  it('names every kind of text, of the legal versions the ones in force, of the campaigns the scheduled ones', async () => {
    const found = await inSuperuserTx(async (db) => {
      const old = await publishedTerms(db);
      const current = await publishedTerms(db);
      await addCountry(db);
      // a product has no text unless it has a description
      await db.rows(
        `update cartlify.products set description = '{"en": "A lamp"}'
         where id = (select min(id) from cartlify.products)`,
      );
      await db.rows(
        `insert into cartlify.shop_settings (key, value, "setById")
         values ('documentFooter', '{"en": "Registered"}', null)`,
      );

      const campaign = async (status: string, content: unknown) => {
        const [row] = await db.rows<{ id: number }>(
          `insert into cartlify.newsletter_campaigns
             (name, status, "scheduledAt", "missingLocale", content, "createdById", "updatedById")
           values ('Texts', $1::cartlify."NewsletterCampaignStatus",
                   case when $1 = 'scheduled' then now() + interval '30 days' end,
                   'skip', $2::jsonb, $3, $3)
           returning id`,
          status,
          JSON.stringify(content),
          root.id,
        );
        return String(row!.id);
      };
      const whole = JSON.parse(
        JSON.stringify(completeContentOf()).replaceAll('"es":', '"eo":'),
      ) as { subject: object; blocks: { title?: Record<string, string> }[] };
      const campaigns = {
        draft: await campaign('draft', completeContentOf()),
        scheduled: await campaign('scheduled', completeContentOf()),
        whole: await campaign('scheduled', whole),
        // the subject is there, the title of a block is not
        half: await campaign('scheduled', {
          ...whole,
          blocks: whole.blocks.map((block) =>
            block.title ? { ...block, title: { en: block.title.en } } : block,
          ),
        }),
      };

      await db.as({ role: 'ROOT', userId: root.id });
      const rows = await db.rows<{ entity: string; id: string }>(
        `select entity, id from cartlify.texts_missing_locale('eo')`,
      );
      return { rows, campaigns, old: String(old), current: String(current) };
    });
    const idsOf = (entity: string) =>
      found.rows.filter((row) => row.entity === entity).map((row) => row.id);

    expect([...new Set(found.rows.map((row) => row.entity))].sort()).toEqual([
      'attribute',
      'attribute_group',
      'attribute_option',
      'category',
      'legal_document',
      'newsletter_campaign',
      'product',
      'shop_country',
      'shop_setting',
      'variant_value',
    ]);
    expect(idsOf('legal_document')).toContain(found.current);
    expect(idsOf('legal_document')).not.toContain(found.old);
    expect(idsOf('newsletter_campaign')).toEqual(
      expect.arrayContaining([found.campaigns.scheduled, found.campaigns.half]),
    );
    expect(idsOf('newsletter_campaign')).not.toContain(found.campaigns.draft);
    expect(idsOf('newsletter_campaign')).not.toContain(found.campaigns.whole);
  });
});

describe('cartlify.text_in', () => {
  it('gives the first language of the ones wanted it has, else the first by its code', async () => {
    const [row] = await inRolledBackTx(async (db) => {
      await db.as({ role: 'GUEST', guestId: randomUUID() });
      return db.rows(
        `select cartlify.text_in(t, variadic array['pt-BR', 'pt', 'en']) as asked,
                cartlify.text_in(t, 'de', 'en') as shop,
                cartlify.text_in(t, variadic array[]::text[]) as first,
                cartlify.text_in(null, 'en') as none
         from (values ('{"uk": "u", "pt": "p", "en": "e"}'::jsonb)) as v(t)`,
      );
    });

    expect(row).toEqual({ asked: 'p', shop: 'e', first: 'e', none: null });
  });
});

// the same rule written in the database and in the server
describe('the lists of the database and of the server', () => {
  it('have one form of a code of a language', async () => {
    const [row] = await inSuperuserTx((db) =>
      db.rows<{ pattern: string }>('select cartlify.locale_code_pattern() as pattern'),
    );

    expect(row!.pattern).toBe(LOCALE_CODE_PATTERN);
  });

  it('give every currency the same digits', async () => {
    const codes = Intl.supportedValuesOf('currency')
      .map((code) => code.toLowerCase())
      .filter((code) => !CURRENCIES_WITH_THREE_DIGITS.has(code));

    const other = await inSuperuserTx(async (db) => {
      const out: string[] = [];
      for (const code of codes) {
        await db.rows(
          `insert into cartlify.shop_settings (key, value, "setById")
           values ('shopCurrency', to_jsonb($1::text), null)`,
          code,
        );
        const [row] = await db.rows<{ digits: number }>('select cartlify.money_digits() as digits');
        if (row!.digits !== currencyDigits(code)) out.push(code);
      }
      return out;
    });

    expect(other).toEqual([]);
  });

  it('open the same settings to everybody', async () => {
    const [policy] = await inSuperuserTx((db) =>
      db.rows<{ rule: string }>(
        `select qual as rule from pg_policies
         where schemaname = 'cartlify' and policyname = 'shop_settings_select'`,
      ),
    );
    const keys = [...policy!.rule.matchAll(/'(\w+)'::/g)].map((match) => match[1]!);

    expect(keys.sort()).toEqual([...PUBLIC_SHOP_SETTINGS_FIELDS].sort());
  });
});
