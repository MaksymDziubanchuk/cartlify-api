# Commands

## Run Commands

```bash
# install the exact versions of package-lock.json; its postinstall generates the Prisma client
npm ci

# development
npm run dev

# build: tsc, then tsc-alias puts relative paths in place of the @… aliases in dist
npm run build

# start the built app with node (dist/index.js); the mail templates are read from src/ in the
# working directory, so src/ stays next to dist/
npm start

# one pass of the newsletters, then exit (dist/jobs/newsletterRun.js, build first): it starts the
# campaigns whose time has come and sends their mails within NEWSLETTER_DAILY_LIMIT per day of the
# shop. It needs the same environment as the server and a reachable redis (it holds a lock there, so
# two passes never run at once). Exit code 0 when the pass ran (also when another pass held the lock),
# 1 when it could not do its work: redis or the database are out of reach, or the stream has a problem
# the pass stopped on (SendGrid refuses the key, a setting is missing, ten mails in a row are
# refused; the log says which, and the stop leaves a mark in Redis for the alert "the sending worker
# stopped", which the next pass that gets a mail taken takes away).
# Run it by hand, or from the service of periodic tasks on a schedule (every few minutes)
npm run newsletter:run

# one run of the terms of the journals (after npm run build): each journal with a term in
# JOURNAL_*_KEEP_DAYS loses its lines older than it, one by one, so a failure of one does not keep
# the others from theirs; the run is one line of the system log with the counts (docs/journals.md).
# Exit code 1 when a journal failed. Run it from the service of periodic tasks once a day
npm run journals:cleanup

# generate prisma client
npm run prisma:generate

# create/apply prisma migration in development
npm run prisma:migrate

# apply existing prisma migrations (deployment style)
npm run migrate:deploy

# lint
npm run lint

# the structure of a database against the reference db/tools/structure_snapshot.txt (read only):
# check compares the test container, check:db the database of DATABASE_URL; save writes a new
# reference from the test container and is committed together with the change of a script or a
# migration
npm run db:snapshot:check
npm run db:snapshot:check:db
npm run db:snapshot:save

# the sql scripts on dev and prod, in this order after the migrations: 02 as a superuser, then 05,
# 03, 04, 06 as cartlify_owner (here, or the workflow "DB — run SQL script"), then 01 as a
# superuser, last: it hands out the rights on what the others made. Every script runs again without
# a change, so the whole order runs every time. 01 and 02 run only by hand, the address of a
# superuser stays off GitHub
# The scripts set a database up: a new one, or one the app is stopped for. They are not for a
# database a running server uses: they recreate triggers, policies and checks in one transaction,
# which takes the strongest locks, and they meet the queries of the server (its workers read the
# tables every few seconds) in a deadlock; the run stops and nothing changes. Stop the app first
# (on Railway: remove the active deployment of the service), run the whole order, then redeploy.
# One command does it all. It asks for the address of the superuser and of the owner of the tables (typed
# or pasted, a star for every sign; it needs a terminal: PowerShell, cmd, or winpty in Git Bash),
# then asks the database, read only, what it needs: the migrations not applied yet and whether its
# structure is the one of the reference. When nothing waits and the structure matches, it applies
# nothing and the app may keep running. Otherwise it asks to type yes (the app must be stopped),
# applies the migrations that wait, all six scripts in their order and checks the structure again;
# it stops at the first step that fails, and the output never shows a password, a host or a port.
# Needs psql on the PATH
npm run db:apply
# the same by hand, a script at a time
psql -v ON_ERROR_STOP=1 -f db/schema/02_extensions.sql "<superuser address>"
psql -v ON_ERROR_STOP=1 -f db/schema/05_fn_and_triggers.sql "<cartlify_owner address>"
psql -v ON_ERROR_STOP=1 -f db/schema/03_policies_and_rls.sql "<cartlify_owner address>"
psql -v ON_ERROR_STOP=1 -f db/schema/04_views.sql "<cartlify_owner address>"
psql -v ON_ERROR_STOP=1 -f db/schema/06_indexes_and_constraints.sql "<cartlify_owner address>"
psql -v ON_ERROR_STOP=1 -f db/schema/01_roles_and_schemas.sql "<superuser address>"

# format: prettier rewrites every file of the project; to format only the files you changed,
# npx prettier --write <files>
npm run format

# type check: the code of src first, then src together with the tests (tsconfig.test.json)
npm run typecheck

# tests: pick test parts in a list (all parts without an interactive terminal): space checks a part
# and moves a service on (skip, mock, real), the key a checks every part and takes every service
# real (again: none), the choice is kept for the next run;
# integration parts rebuild the Docker test database first and remove it after the run,
# Docker must be running;
# every answer of the app in the integration tests is held against the Swagger document: a status,
# an error code or a field it does not describe fails the test (tests/helpers/contract.ts)
npm test

# keep the test database running after the tests to look inside
npm test -- api:orders --keep-db

# no coverage: about a sixth faster, for a run that only asks whether the tests pass
npm test -- --no-coverage

# the test database alone, built from the Prisma migrations and the SQL scripts exactly as a
# deployment does it (then compared with the reference of the structure); the integration tests
# connect only to it, a run stops before the app is imported if the addresses are others
npm run db:test:up
npm run db:test:down

# tests by part name or group (all, unit, integration, api)
npm test -- unit api:orders

# options of Jest go after a second --; one file or a few: the path is taken as it is
# (--runTestsByPath), without it a path is joined with the folder of the part and runs the whole part
npm test -- api:products --workers=2 -- --runTestsByPath tests/integration/api/products/variantCard.test.ts

# the whole suite on two workers, with the deprecation notices traced to the line that causes them
NODE_OPTIONS=--trace-deprecation npm test -- all --workers=2

# rerun only the tests that failed last time
npm test -- --failed

# integration files run at the same time, one more than the cores docker has, at most one per
# core and at most 6 (they share the database); when docker keeps cores of its own (Docker Desktop),
# at most the cores of the machine but docker's and two more; one by one:
npm test -- --workers=1
# a file that changes what the whole shop sees and cannot undo it (a version of the terms in
# force) is named *.shopwide.test.ts: it runs after the others and alone
# (tests/setup/sequencer.mjs, tests/setup/integration.shopState.ts)

# the "estimated" of the line Time of jest is the guess of the launcher, which keeps the time of
# every file and of the last run of the same parts (node_modules/.cache/cartlify-tests/pace.json,
# tests/setup/runPace.mjs), the mocks and each set of real services apart; the first run of a file
# has no time yet. From a minute on the line tells minutes and seconds (20 min 52 s)

# Jest gives every test file its own copy of the modules, and V8 keeps the copy of a finished file
# reachable from its caches of compiled code until a last resort collection: without one a worker
# grew by the size of the app (about 70 MB) a file and met the heap limit of Node after some forty
# files. tests/setup/integration.gc.ts makes that collection after every integration file (the
# runner starts node with --expose-gc), so a worker stays at the size of a file or two. A worker
# over 1500 MB (workerIdleMemoryLimit in jest.config.js) is still replaced after its file, the
# fallback for Jest started without --expose-gc; one worker is --maxWorkers=1 for this reason
# (a runner told --runInBand has no worker to replace)

# the driver of postgres takes one statement at a time on a connection and a transaction has one
# connection: statements of one transaction sent side by side (Promise.all over its queries, or a
# query of Prisma that asks for three relations or more) make the driver give a deprecation notice
# (pg 8; pg 9 refuses the statement). tests/setup/integration.driver.ts fails the test that got
# the notice, so a place of this kind is found by the test that runs it

# on GitHub the same parts and services run by hand: Actions -> CI — Tests (manual) -> Run workflow (docs/ci.md)
# external services answer from mocks unless the run names them (the Services checkboxes,
# or service:<name>). Real SendGrid takes SENDGRID_API_TEST_KEY and EMAIL_FROM, an address of the
# authenticated domain, from .env (never SENDGRID_API_KEY); the name and the reply address of the
# mails are the data of the shop of the tests. The tests send every mail in sandbox mode, SendGrid
# checks it and delivers nothing. GitHub Actions takes the secrets of the same names
npm test -- api:auth service:sendgrid

# real Cloudinary takes CLOUDINARY_* from .env: Cloudinary has no test mode, the upload tests
# upload into the test/ folder of the account and delete what they uploaded. GitHub Actions
# takes the CLOUDINARY_URL secret. The tests read the files they check through the admin api,
# which answers a few hundred calls an hour (500 on the free plan): the launcher asks what is
# left before the run, stops when a run of the same parts took more the last time, and names
# what the run took in the summary
npm test -- api:users api:products service:cloudinary

# Stripe answers from a mock of the test sandbox unless the run takes it for real: then the
# payment tests use Stripe in test mode with STRIPE_TEST_SECRET_KEY from .env (never
# STRIPE_SECRET_KEY). Either way they open payment pages, pay them with a test card and deliver
# the events to the webhook themselves, so the sandbox needs no webhook endpoint. Keep `stripe
# listen` off during a real run, it would forward their events to a dev server. The answers the
# mock gives are checked against the sandbox by tests/integration/api/payments/stripeAnswers.test.ts
# in both modes. GitHub Actions takes the STRIPE_TEST_SECRET_KEY secret
npm test -- api:payments api:orders service:stripe

# the bot tests answer as the model themselves; the tests of the model itself
# (api/chat/model.test.ts, and the check of a review comment in api/products/reviewCheck.test.ts)
# ask OpenAI for real with OPENAI_API_TEST_KEY from .env (never OPENAI_API_KEY), a few cents a
# run, and check the form of the answer, not its words. GitHub Actions takes the
# OPENAI_API_TEST_KEY secret
npm test -- api:chat api:products service:openai

# the captcha (Cloudflare Turnstile) answers from a mock of siteverify unless the run takes it for
# real: then the requests go to the real service with the dummy secret keys Cloudflare publishes for
# testing, which need no widget, no account and no secret of ours (the secret of the app in the
# tests is the dummy one that passes). The answers the mock gives are checked against the real
# service by tests/integration/api/auth/turnstileAnswers.test.ts in both modes
npm test -- api:auth service:turnstile

# the delivery provider (ShippyPro) answers from a mock unless the run takes it for real (by the
# words, or in the list like every other service). For real every test asks the
# account whatever costs no label: the prices of its Generic carrier, the search and the void of
# the parcels it made, the catalog of the carriers; the mock adds a carrier that voids (MockExpress)
# and answers the outages, the refusals and the events of the webhook. A parcel is never made at the
# account (each takes a label, and the account has no sandbox): the mock makes every parcel.
# SHIPPYPRO_API_TEST_KEY comes from .env (never SHIPPYPRO_API_KEY), the key of an account with the
# carrier Generic connected (service Standard, its table for the whole world: 0-5 kg 4 EUR, up to
# 500 kg 10 EUR, the account in EUR), as the mock has it.
# The limit of the requests is of the plan of the account: the requests of the whole run go one at
# a time through the test redis, at first at the pace of the documentation (20 in 10 seconds); a
# 429 closes the account for every file as long as it says (Retry-After), the request goes again
# and the pace halves for the rest of the run, so any plan ends at the pace it takes (the trial
# account: about one request in 2-3 seconds). A request waits for its turn outside the time the app
# gives the service, and a test has 5 minutes in this mode: a real run of the delivery is slow
npm test -- providers api:orders api:delivery flows service:shippypro

# unit or integration tests only
npm run test:unit
npm run test:integration

# demo data through the routes of a running api: a tree of categories, 16 products with one, two or
# three variants each (26 in all, every variant with its pictures, price and article number), the
# stock of each variant by a delivery, sales, three buyers with carts, orders, reviews and
# favorites of variants; what is there stays, a run adds only what is missing. The shop lets a buyer in only with a confirmed
# email: the first run registers the buyers, confirm the mails, the next run gives them their
# orders. DEMO_EMAIL_DOMAIN is the domain of their addresses (example.com reaches nobody). The
# registration asks for the answer of the captcha: the script sends the one of a dummy widget, which
# a server whose TURNSTILE_SECRET_KEY is the dummy secret of Cloudflare (local, dev until the
# frontend has its widget) takes, and a server with the secret of a real widget refuses
DEMO_API_URL='<api url>' DEMO_ADMIN_EMAIL='<admin email>' DEMO_ADMIN_PASSWORD='<password>' \
  DEMO_ADMIN_CODE='<the code the authenticator app of the admin shows now>' \
  DEMO_USERS_PASSWORD='<password of the buyers>' node db/tools/demo_data.mjs

# a copy of prod for dev with made-up people, not a backup: prod is read into a throwaway
# postgres container, its buyers, orders, chats and logs are anonymized there, the dump goes to
# db/restore/ (git ignores it) and into dev with the owners and rights of the scripts. Both urls
# of a superuser, given on the command only; Docker must be running. --dump-only makes the dump
# only, --from <dump> restores dev from one; DEV_USERS_PASSWORD gives the buyers of the copy a
# password
PROD_URL='<prod superuser url>' DEV_URL='<dev superuser url>' node db/tools/dev_restore_from_prod.mjs
```
