# Architecture

## Project Goals

Cartlify was built to demonstrate backend engineering decisions that are relevant in a real commercial project:

- modular Fastify architecture
- strict TypeScript boundaries between controllers, services, DTOs, and schemas
- PostgreSQL-first design with custom SQL layer, RLS, functions, views, and indexes
- role-based access control for `GUEST`, `USER`, `ADMIN`, and `ROOT`
- a catalog of products with variants (a size, a colour), pictures a variant picks from the gallery of its product, a directory of characteristics, and stock in batches with a log of every change
- consistent order flow with background timeout handling
- real-time support chat with guest/user/admin flows
- AI-assisted product and support conversations with fallback behavior
- shop data root changes without a deploy (a table with versions, not environment variables) and mails, the chat bot and the payment page that answer in the customer's own language, through a shared dictionary (i18next)
- every outside service (payments, delivery, taxes, fiscal receipts, mail, files, AI, captcha, login with an account elsewhere) behind an interface of its kind, so a provider is replaced or joined by another without touching the rest of the app ([providers](providers.md))
- documented REST API surface through Swagger/OpenAPI
- API design that can later support SSR, GraphQL, and additional real-time features

## Technology Stack

| Area                          | Technologies                                                                                                                                                                                                                                                    | Status      |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Runtime                       | Node.js, TypeScript                                                                                                                                                                                                                                             | Implemented |
| Web framework                 | Fastify                                                                                                                                                                                                                                                         | Implemented |
| Database access               | PostgreSQL, Prisma                                                                                                                                                                                                                                              | Implemented |
| DB hardening layer            | raw SQL scripts for roles, schema, RLS, views, functions, triggers, indexes                                                                                                                                                                                     | Implemented |
| Authentication                | JWT, HttpOnly cookies, refresh flow, a second step for the admins and root ([two-factor](two-factor.md))                                                                                                                                                        | Implemented |
| Authorization                 | RBAC + PostgreSQL RLS context                                                                                                                                                                                                                                   | Implemented |
| API documentation             | Swagger / OpenAPI                                                                                                                                                                                                                                               | Implemented |
| Realtime chat                 | WebSocket chat endpoint and event-based messaging                                                                                                                                                                                                               | Implemented |
| AI assistant                  | OpenAI-powered chatbot service with product/support context                                                                                                                                                                                                     | Implemented |
| Payments                      | Stripe payment pages (card with Google Pay and Apple Pay, PayPal, Bizum) and webhook, a money journal, refunds, disputes followed to their end                                                                                                                  | Implemented |
| Delivery                      | ShippyPro: the carriers priced for an address, the parcels with their labels, their voids and the events of the webhook                                                                                                                                         | Implemented |
| Taxes                         | the own tax of the shop: the tax of a sale by the country of the buyer, thresholds, invoices and credit notes in PDF, a VAT report                                                                                                                              | Implemented |
| Fiscal receipts               | fiskaly SIGN ES (Verifactu, Spain), or none for a shop whose sales need no receipt                                                                                                                                                                              | Implemented |
| Media                         | Cloudinary                                                                                                                                                                                                                                                      | Implemented |
| Email                         | SendGrid: a stream for the orders, one of its own for the newsletters                                                                                                                                                                                           | Implemented |
| Captcha                       | Cloudflare Turnstile on the forms that mail or open an account                                                                                                                                                                                                  | Implemented |
| OAuth                         | Google, GitHub, LinkedIn                                                                                                                                                                                                                                        | Implemented |
| Cache / background processing | Redis, order timeout worker, the money worker, the worker of the parcel voids, the worker of the receipts, the worker of the chats of the support, the lock of the newsletter pass                                                                              | Implemented |
| Internationalization          | i18next, a dictionary file per language (`src/locales/`)                                                                                                                                                                                                        | Implemented |
| Lint / formatting             | ESLint, Prettier                                                                                                                                                                                                                                                | Implemented |
| Testing                       | Jest unit and integration tests, PostgreSQL and Redis in Docker                                                                                                                                                                                                 | Implemented |
| CI utilities                  | GitHub Actions: code, tests in groups, vulnerabilities, the licenses and vulnerabilities of changed packages, secrets (Gitleaks), the workflows (zizmor), a passive scan of the running server (ZAP), the DB against its snapshot; DB migration and SQL by hand | Implemented |

## Project Structure

```text
Cartlify/
├── db/
│   ├── schema/                 # raw SQL, see "The database" below: roles, extensions, RLS, views, functions, indexes
│   ├── data/                   # the scripts that clear data stay local, not in git
│   └── tools/                  # test database build, the apply of the migrations and the scripts to dev or prod (npm run db:apply), structure snapshot (the reference of the structure), anonymized copy of prod for dev, demo data
├── prisma/                     # Prisma schema and migrations (tables only)
├── src/
│   ├── assets/fonts/           # the fonts of the PDF documents (Noto Sans, OFL-1.1)
│   ├── config/                 # env and service configs, the shop settings module, i18next (src/locales/*.json)
│   ├── locales/                # one dictionary file per language the server answers in (en.json, uk.json, es.json)
│   ├── db/                     # Prisma client and transactions, DB actor context, admin log and system log writers, whom the system works for and the links to the return log, names of variants, expired stock, cost of the last delivery
│   ├── helpers/                # shared helpers / normalizers (fields of variants, characteristics, parties, the filter by characteristics, locale)
│   ├── jobs/                   # commands run on a schedule, not by a request: the pass of the newsletters (npm run newsletter:run) and the cleanup of the journals by their terms (npm run journals:cleanup)
│   ├── middlewares/            # auth, RBAC, logging, error handling, id validation
│   ├── plugins/                # Fastify plugins, including Swagger/OpenAPI registration
│   ├── providers/              # the outside services, a folder for each kind and in it one for each provider (see providers.md)
│   │   ├── payments/           # stripe/
│   │   ├── delivery/           # shippypro/
│   │   ├── mail/               # sendgrid/
│   │   ├── files/              # cloudinary/
│   │   ├── ai/                 # openai/
│   │   ├── captcha/            # turnstile/
│   │   ├── identity/           # google/, github/, linkedin/
│   │   ├── tax/                # own/: the tax of a cart by the rules root wrote
│   │   └── receipts/           # fiskaly/, none/: the fiscal receipt of a document
│   ├── redis/                  # Redis client and keys
│   ├── routes/api/
│   │   ├── auth/
│   │   ├── users/
│   │   ├── products/           # products, variants, gallery, prices and sales, stock, reviews
│   │   ├── attributes/         # directory of characteristics and the sets a category asks for
│   │   ├── parties/            # manufacturers and persons responsible in the EU
│   │   ├── documents/          # PDF documents of products
│   │   ├── categories/
│   │   ├── favorites/
│   │   ├── orders/
│   │   ├── returns/            # statements of withdrawal and of return, the money back
│   │   ├── withdrawals/        # the public form of withdrawal, no account needed
│   │   ├── payments/
│   │   ├── delivery/
│   │   ├── reviews/
│   │   ├── admin/
│   │   ├── root/
│   │   ├── newsletters/        # the subscription, the pages behind the mail links, campaigns, subscribers, the blocklist
│   │   ├── mail/               # the webhook of the mail provider: the events of the mails of the newsletters and of the buyers
│   │   ├── shopSettings/       # the data of the shop root changes without a deploy (public, admin and root routes)
│   │   ├── system/             # health, readiness
│   │   ├── chat/
│   │   └── legal/
│   ├── schemas/                # shared AJV schemas and DTO schemas
│   ├── services/               # cross-module services
│   │   ├── documents/          # the PDF of an invoice or a credit note, drawn from the row the database keeps
│   │   └── email/templates/    # mails as .html and .txt files with {{marks}}: auth/, newsletters/, orders/, returns/, users/
│   ├── types/                  # DTOs and shared TypeScript types
│   ├── utils/                  # JWT, the avatar of an account, app errors
│   └── workers/                # background workers
├── tests/
│   ├── unit/                   # no database or network, mirrors src/ paths
│   ├── integration/            # api/<module>, db, flows, worker, config (the mail streams, the shop settings), providers (the contract of each kind) against the Docker test stack; every answer is held against the Swagger document
│   ├── helpers/                # app startup for app.inject, test environment guard, the actors and the factories of rows, readers of the database, the mocks of the outside services, the check of every answer against Swagger
│   ├── fixtures/               # static files used by tests
│   ├── setup/                  # per-project jest setup, keeps the local .env out of tests
│   ├── coverage/               # generated coverage report (gitignored)
│   └── run.mjs                 # test launcher behind npm test
├── docker-compose.test.yml     # disposable PostgreSQL and Redis for integration tests
├── .github/workflows/          # the checks (ci-*.yml), the manual tests and DB workflows, docs/ci.md
├── .zap/                       # the hook and the rules of the passive scan (CI — DAST)
└── package.json
```

## The Database

The database is built from the Prisma migrations (tables only) and six SQL scripts, and the rest of the rules live there, not in the server:

| Script                                     | What it holds                                                                                                                                                                 |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db/schema/01_roles_and_schemas.sql`       | the schema, the roles (`cartlify_owner`, `cartlify_app`, `cartlify_readonly`), their rights, the list of functions the app may call; run first and again last, as a superuser |
| `db/schema/02_extensions.sql`              | the extensions (`pg_trgm`, `unaccent`) and the index of the name search of products; run as a superuser after the migrations                                                  |
| `db/schema/05_fn_and_triggers.sql`         | functions and triggers: stock and batches, orders, reviews, the names of variants, the stock log, the money journal, refunds, disputes and holds, the guards of columns       |
| `db/schema/03_policies_and_rls.sql`        | row level security policies, driven by the actor of the transaction (role, user, guest)                                                                                       |
| `db/schema/04_views.sql`                   | views: the statistics of the admin, the required characteristics of a category, the variants that lack one                                                                    |
| `db/schema/06_indexes_and_constraints.sql` | indexes and checks Prisma cannot express                                                                                                                                      |

The order of a build is `01`, the migrations, `02`, `05`, `03`, `04`, `06`, `01` again (`db/tools/test_db_build.mjs`). Every script runs again without a change, and `npm run db:snapshot:check` compares the structure of a database with the reference `db/tools/structure_snapshot.txt`.

**Time is UTC.** The columns keep times without a zone, in UTC, and the roles of the shop and the database itself run every session in UTC (`timezone = 'UTC'`, `db/schema/01`), whatever the server is set to; the SQL takes the time as `now() AT TIME ZONE 'UTC'`. A time in the zone of a person appears only where it is shown to one: mails, documents, the frontend, the periods of the reports by the zone root names.

**Lists kept in two places.** A list that lives in the code and in the database is held by a test that fails when they part: the keys of the settings of the shop (`SHOP_SETTING_KEYS` and `shop_setting_value_valid`, `tests/integration/db/shopSettingKeys.test.ts`), the functions the app may call (`db/schema/01`, `tests/integration/db/grants.test.ts`), the structure of the database (`npm run db:snapshot:check`).

**No silent zero.** A value money, stock, tax or delivery depend on (a weight, a size, a price, a rate of the tax, a cost) is never taken as 0 when it is missing: it is a refusal with a code, or an alert; 0 is only the sum of nothing.

The scripts are for setting a database up, a new one or one the app is stopped for, never for a database a running server uses: they recreate triggers, policies and checks in one transaction with the strongest locks, and the queries of a running server (its workers read the tables every few seconds) end such a run in a deadlock, with nothing changed. The commands and the order are in [commands](commands.md).

The catalog model, in tables: `products` (what variants share), `product_variants` (price, sale, stock, codes, weight and sizes), `product_images` (the gallery) and `variant_images` (the pictures a variant shows, in its own order), `attribute_groups`, `attributes`, `attribute_options`, `category_attributes` (the directory of characteristics and the sets a category asks for) and `variant_attribute_values` (the values a variant has), `parties` and `documents` with `product_documents` (GPSR data), `product_batches` with `order_batch_allocations` (stock in batches and which batch a sale took) and `stock_log` (a line for every change of the stock of a variant, only added to). Orders, carts, favorites and the log of prices point to the variant (`variantId`) next to the product. See [Products, variants and characteristics](variants.md).

The money, in tables: `money_log` (a line for every movement of money of an order, a statement or a dispute, the sum signed, only added to: its guard `money_log_append_only` lets a few fields be written once, from empty, and nothing else) and `payment_disputes` (the description and the current state of a dispute at the bank, without a sum). Next to them the current state stays where it is read: `orders.holds` (what holds a paid order from its sending) and `orders.fraudWarnedAt`, `returns.refundedTotal` (counted by a trigger from the journal), `return_items.paidUnits` (the units of a row money already with the buyer pays, marked at the reception; what it pays is read from the decided lines, `return_row_shares`); the costs of the sends and of the parcels back are lines of the journal, not columns. Only functions of `05` write the journal, each in the transaction that changes the state, through the internal `log_money_change` (the app cannot call it): `pay_order` (the payment in two parts), `record_late_payment`, `begin_payment_refund`, `begin_return_refund` (a transfer in parts, for what the decisions on money already with the buyer do not pay of its rows, `return_row_shares`), `settle_money_refund` (the one end of every refund of the app), `record_hand_refund`, `record_refund_bank_reference`, `mark_return_refunded_outside`, `mark_payment_refund_outside`, `record_return_shipment` and `set_return_shipment_cost`, `record_order_shipment_cost`, `sync_payment_dispute` (a dispute from a snapshot of Stripe, its money once for each balance transaction, the hold of the order), `mark_dispute_drafted`, `hold_payment_review`, `release_payment_review`, `hold_fraud_warning`, `begin_compensation` (a compensation by the button of the app), `record_money_received` and `record_carrier_money` (money the shop got back outside the app), `correct_money_received` (a sum of them written wrong), `decide_order_hold`, `decide_money_use` and `share_money_line` (what money given back by hand or taken by a bank was for, `write_money_use`). A trigger of the orders refuses the step of a held order to shipped (`ORDER_ON_HOLD`). See [Payments](payments.md) and [Disputes](disputes.md).

The newsletters, in tables: `newsletter_subscriptions` (the current state of a subscription), `newsletter_subscription_events` (its journal, only added to), `newsletter_campaigns`, `newsletter_recipients` (a row for each subscriber a campaign goes to) and `newsletter_form_blocklist` (a keyed hash of an address, no address). Nobody but the database functions of `05` writes the subscriptions and their journal; the right to run the newsletters is a column of `users` that only a function of root changes ([newsletters](newsletters.md)).

## Production Notes

This repository is still in active development and should not be treated as a fully production-ready deployment package yet.

Current production-oriented pieces already present:

- PostgreSQL RLS and custom SQL hardening scripts
- separate runtime and migration database credentials
- Redis-backed order timeout worker, and a money worker on the database alone (refunds in transit, disputes whose step did not finish)
- a worker of the parcels that asks the delivery provider every minute to void the parcels waiting for their void
- JWT cookie auth with refresh-token flow
- OAuth support
- structured backend module boundaries
- Swagger/OpenAPI documentation deployed with the running API
- the checks of GitHub Actions on every push and pull request: code, tests in three groups, vulnerabilities, the licenses of changed packages, secrets, the workflows, a passive scan of the running server, the database against its snapshot ([CI](ci.md))
