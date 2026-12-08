# Configuration

## Environment Variables

The repository contains `.env.example` with every variable read by `src/config/env.ts` and `prisma/schema.prisma`, plus `STRIPE_TEST_SECRET_KEY`, which only the tests read.

Some of what used to be an environment variable now lives in the `shop_settings` table instead, because root changes it without a deploy: delivery, the brand of a mail, the reservation and payment page minutes, the check of reviews, the limits a moderator's removals run into, the grace days of withdrawal, how many newsletter campaigns may go out in a window of days, the name the newsletters are sent under, the domains a newsletter text may name besides the shop's own, the logo, and which languages the shop answers in. See [shop settings](shop-settings.md) for the full list, the versions, and what a request does with a field root never filled in. What the variables of the newsletters and the captcha are for, and the setup outside the code (the SendGrid stream, the Event Webhook, Turnstile), is in [newsletters](newsletters.md).

A practical local example:

```env
# development, test or production (development unless given); any other value stops the start
NODE_ENV=development
PORT=3000
HOST=0.0.0.0
# frontend address: mail links, oauth redirects and the only site CORS and the chat websocket let in
# (for example https://shop.example.com; locally the frontend dev server). Required: the start stops
# without it in development and production (every link of a mail is built on it); only the tests
# fall back to http://localhost:3000
WEB_ORIGIN=https://shop.example.com
# address the API is reached on from outside (an https address in production, no path): the one-click unsubscribe of a newsletter mail (the header List-Unsubscribe) names it. Required in development and production, the start stops without it (only the tests may go without)
API_ORIGIN=https://api.shop.example.com
# domain the site lives on, without https:// (required in development and production, only the tests fall back to example.com): a deleted account gets an address on it
SITE_DOMAIN=shop.example.com
# the fewest days a privacy policy keeps the tax documents, the bound of the law (Spain: Código de Comercio, art. 30, 6 years); root publishes no policy below it. Required in development and production
RETENTION_TAX_DOCUMENTS_MIN_DAYS=2190
# the pages of the frontend on WEB_ORIGIN the server links to and sends the browser back to, a path from /;
# the page of an order or of a product names it by {id}
# the page a login with google, github or linkedin comes back to
WEB_PAGE_OAUTH_CALLBACK=/auth/callback
# the page the mail after a change of the password links to
WEB_PAGE_LOGIN=/web/login
# the page the link of an email verification opens, with #token= (after the #, which no server sees; the page posts it to POST /api/auth/verify; no # in the value)
WEB_PAGE_VERIFY_EMAIL=/web/login
# the page the link of a password reset opens, with #token= (after the #, which no server sees; the page posts it with the new password to POST /api/auth/password/reset; no # in the value)
WEB_PAGE_PASSWORD_RESET=/web/auth/reset
# the page the stripe payment page sends the buyer back to, with ?session_id=
WEB_PAGE_CHECKOUT_SUCCESS=/checkout/success
# the page the stripe payment page sends the buyer back to on cancel, with ?orderId=
WEB_PAGE_CHECKOUT_CANCEL=/checkout/cancel
# the page the mails of an order link to
WEB_PAGE_ORDER=/orders/{id}
# the page of the form of withdrawal the mails link to; the code of the order follows the # of the link
WEB_PAGE_WITHDRAWAL=/orders/{id}/withdrawal
# the page the mail of a delivered order asks to rate each product on
WEB_PAGE_PRODUCT_REVIEWS=/products/{id}#reviews
# the page of a product the cards of a newsletter mail link to ({id} once)
WEB_PAGE_PRODUCT=/products/{id}
# the page of a category the cards of a newsletter mail link to ({id} once)
WEB_PAGE_CATEGORY=/categories/{id}
# the page the mails of the alerts of an admin or root open
WEB_PAGE_ADMIN_ALERTS=/admin/alerts
# the page the link to a new email of an account opens, with #token= (no # in the value)
WEB_PAGE_EMAIL_CHANGE=/account/email/confirm
# the page the link "this is not me" to the address before a change opens, with #token= (no # in the value)
WEB_PAGE_EMAIL_UNDO=/account/email/undo
# the page the button "Confirm the subscription" of the newsletter mail opens, with #token= (no # in the value)
WEB_PAGE_NEWSLETTER_CONFIRM=/newsletter/confirm
# the page the button "This is not me" of the same mail opens, with #token= (no # in the value)
WEB_PAGE_NEWSLETTER_DECLINE=/newsletter/decline
# the page "Manage the subscription" of the newsletter mails opens, with #token= (no # in the value); the unsubscribe button of a mail leads there too, with #unsubscribe=
WEB_PAGE_NEWSLETTER_MANAGE=/newsletter/manage

# PostgreSQL
DATABASE_URL=postgresql://cartlify_app:your_password@localhost:5432/cartlify_dev
MIGRATION_DATABASE_URL=postgresql://cartlify_owner:your_password@localhost:5432/cartlify_dev
DEV_SHADOW_DATABASE_URL=postgresql://cartlify_owner:your_password@localhost:5432/cartlify_shadow

# Auth / cookies (lifetimes in seconds: a value that is not a positive whole number stops the start)
JWT_ACCESS_SECRET=replace_this_access_secret
JWT_ACCESS_TTL_SHORT=1200
JWT_ACCESS_TTL_LONG=3600
JWT_REFRESH_SECRET=replace_this_refresh_secret
JWT_REFRESH_TTL_SHORT=86400
JWT_REFRESH_TTL_LONG=2592000
GUEST_ID_TTL=157680000
RESET_TTL_MS=3600000
# the life of the link of an email verification in ms (a day unless given)
VERIFY_TTL_MS=86400000
BCRYPT_ROUNDS=12
# the requests a minute one address may make (100 unless given)
RATE_LIMIT_MAX=100
# multiplies every limit of a route (1 unless given)
REQUEST_LIMITS_SCALE=1
# the proxies in front of the server whose x-forwarded-for is trusted (1 unless given: railway puts one)
TRUST_PROXY_HOPS=1
# true logs the addresses of each request, to check how many proxies a new host puts in front
LOG_REQUEST_ADDRESSES=false
# the most requests of each limit of a route, the windows stay in the code
# the logins from one address in 10 minutes
LIMIT_LOGIN_PER_ADDRESS=30
# the logins of one email in 10 minutes
LIMIT_LOGIN_PER_EMAIL=10
# the registrations from one address in an hour
LIMIT_REGISTER_PER_ADDRESS=10
# the registrations of one email in 3 minutes; only a registration that succeeds counts
LIMIT_REGISTER_PER_EMAIL=1
# the mails of a reset or a verification from one address in 15 minutes
LIMIT_MAIL_PER_ADDRESS=10
# the mails of a reset or a verification to one address in 3 minutes
LIMIT_MAIL_PER_EMAIL=1
# the payment pages of a user in a minute
LIMIT_CHECKOUT_PER_USER=10
# the requests of a user in a minute that price the delivery of the cart, the confirmations too:
# each may ask the delivery provider, whose account takes a few requests a second for the whole shop
LIMIT_DELIVERY_PRICES_PER_USER=30
# the orders of a buyer that wait for their payment at once, each holding its units for the
# reservation: another confirmation is refused until one is paid, its payment cancelled or its
# reservation over
LIMIT_WAITING_ORDERS_PER_USER=3
# the changes of the password of a user in 15 minutes
LIMIT_PASSWORD_CHANGE_PER_USER=10
# the exports of the data of a user in an hour
LIMIT_EXPORT_PER_USER=1
# the reviews of a user in an hour
LIMIT_REVIEW_PER_USER=30
# the translations of the texts of a campaign a manager of the newsletters asks for in an hour
LIMIT_NEWSLETTER_TRANSLATE_PER_USER=20
# the test mails of a campaign a manager of the newsletters sends in an hour, in all campaigns together
LIMIT_NEWSLETTER_TEST_PER_USER=30
# the requests from one address to the pages behind the links of the newsletter mails (confirm, "this is not me", the management of a subscription) in 10 minutes: a fixed window, it starts with the first request of the address and ends 10 minutes later, then the count starts over
LIMIT_NEWSLETTER_LINK_PER_ADDRESS=60
# the requests from one address to the unsubscribe button of the newsletter mails (the one-click POST of a mail client and the GET of its link, one count, apart from the one above) in 10 minutes, the same kind of fixed window, which the general limit above does not count; wide because a mailbox provider unsubscribes many readers from the few addresses of its servers
LIMIT_NEWSLETTER_UNSUBSCRIBE_PER_ADDRESS=1000
# the calls of an admin by the button of a chat the bot could not answer, from a user in an hour
LIMIT_CHAT_CALL_ADMIN_PER_USER=10
# the statements of withdrawal a user makes from their account in an hour
LIMIT_WITHDRAWAL_PER_USER=10
# the requests of the public form of withdrawal from one address in an hour
LIMIT_WITHDRAWAL_FORM_PER_ADDRESS=20
# the requests of the public form of withdrawal for one order without its code, from every address, in an hour
LIMIT_WITHDRAWAL_FORM_PER_ORDER=5
# the requests of the public form of withdrawal with the same phone (or name) of a recipient without the code, from every address, in an hour
LIMIT_WITHDRAWAL_FORM_PER_DATA=5
# the wrong passwords of an account before its login pauses for a minute, doubling after
LOGIN_FAILURES_BEFORE_PAUSE=5
# the biggest file of a form in bytes and the most pictures in the gallery of a product; the most
# variants of a product and the most pictures of the gallery one variant shows; the biggest PDF of a
# document in bytes and the most documents of a product. The start stops above a bound (a zero too
# many would let one request write thousands of rows): 100000000 bytes for a file or a document,
# 1000 pictures in a gallery, 10000 variants of a product, 100 pictures of a variant, 100 documents
# of a product
UPLOAD_MAX_BYTES=5000000
PRODUCT_IMAGES_MAX=50
PRODUCT_VARIANTS_MAX=200
VARIANT_IMAGES_MAX=10
DOCUMENT_MAX_BYTES=20000000
PRODUCT_DOCUMENTS_MAX=20
# the values one characteristic of a choice has at most (10000 at most)
ATTRIBUTE_OPTIONS_MAX=500
# the values of a set (a characteristic that holds several values of its list) one variant has for
# one characteristic (1000 at most)
ATTRIBUTE_MULTI_VALUES_MAX=50
# the time zone of the days and months of the reports (Europe/Madrid unless given)
SHOP_TIME_ZONE=Europe/Madrid

# Redis
REDIS_URL=redis://localhost:6379
REDIS_ORDER_TIMEOUT_WORKER_MS=3000

# The provider of each kind of outside service the server has one of at a time (see providers.md):
# the name of a provider of its registry, the one here unless set; a name the registry has no
# provider for stops the start. The payment providers and the providers of accounts are offered side
# by side and need no choice
MAIL_PROVIDER=sendgrid
FILE_STORAGE_PROVIDER=cloudinary
AI_PROVIDER=openai
CAPTCHA_PROVIDER=turnstile
DELIVERY_PROVIDER=shippypro
TAX_PROVIDER=own
RECEIPT_PROVIDER=none

# fiskaly, the receipts provider (see taxes.md): the key of the managed organization of the shop and
# the environment of the key, test or live (test unless set; another word stops the start)
FISKALY_API_KEY=
FISKALY_API_SECRET=
FISKALY_ENVIRONMENT=test

# ShippyPro, the delivery provider (see delivery.md): the key of the account (API, API Key in its
# dashboard, Full Access). Without it the method carrier cannot be switched on. With it the secret of
# the webhook is required, the start stops without it in development and production, and with one
# shorter than 32 characters (the route is outside the request rate limit): the value of the custom
# header X-Webhook-Secret of the webhook in the dashboard of ShippyPro, a random text such as
# openssl rand -base64 32
SHIPPYPRO_API_KEY=
# the key the tests take for the real ShippyPro (npm test -- service:shippypro), never the one of
# the app: an account with the carrier Generic as the mock has it (commands.md)
SHIPPYPRO_API_TEST_KEY=
SHIPPYPRO_WEBHOOK_SECRET=

# OpenAI / AI assistant and the check of the comments of reviews; the check asks the model for
# temperature 0, a model that does not take it (a reasoning one) lets every comment through
OPENAI_API_KEY=
OPENAI_MODEL=gpt-4.1-mini
OPENAI_TIMEOUT_MS=12000
OPENAI_MAX_OUTPUT_TOKENS=450
# the answers of the chat bot a guest and a user get in 24 hours (30 and 100 unless given); a user
# with an unconfirmed email counts as a guest
CHAT_BOT_GUEST_DAILY_TURNS=30
CHAT_BOT_USER_DAILY_TURNS=100
# the turns of guests and unconfirmed users from one address in 24 hours (60 unless given); a new
# cookie or a new account does not reset them
CHAT_BOT_IP_DAILY_TURNS=60
# the turns of the whole shop that call the model in 24 hours (3000 unless given): the ceiling of the
# bill of the bot, past it the bot answers with its fallback text and asks the model nothing
CHAT_BOT_SHOP_DAILY_TURNS=3000

# Cloudinary (required: the app does not start without CLOUDINARY_URL or the three keys;
# the upload tests use them too, see Run Commands)
CLOUDINARY_CLOUD_NAME=
CLOUDINARY_API_KEY=
CLOUDINARY_API_SECRET=
CLOUDINARY_URL=

# SendGrid (the mails of the shop: the confirmation of an account, the orders, the returns). Both
# are required: the start stops without one of them in development and production, only the tests
# go without
SENDGRID_API_KEY=
EMAIL_FROM=
# The Verification Key SendGrid shows for the Event Webhook of that account (the base64 of a DER
# public key of the curve P-256; any other key stops the start), required in development and
# production. Its webhook posts to the same address as the one of the newsletters
# (/api/mail/sendgrid/webhook) the events Dropped, Bounced and Delivered: the mails of the
# buyers that did not arrive are kept on their order or statement (docs/features.md). One account for
# both streams (development only) has one webhook and one key: both settings take it
SENDGRID_WEBHOOK_KEY=

# The newsletters and the captcha: all of these are required, the start stops without them in
# development and in production (the dev server is a copy of production); only the tests have values
# of their own. A value of spaces only is missing too. The newsletters go through a SendGrid stream of
# their own, apart from the mails of orders above: another API key, another Event Webhook, lists of
# complaints and bounces of their own (a separate account or subaccount; one account for both is for
# development only, and its lists overlap).
# The key of the SendGrid account of the newsletters, with the rights Mail Send and Suppressions
SENDGRID_NEWSLETTER_API_KEY=
# The Verification Key SendGrid shows for the Event Webhook of that account: the base64 of a DER
# public key of the curve P-256 (ECDSA). Any other key stops the start
SENDGRID_NEWSLETTER_WEBHOOK_KEY=
# The sender of the newsletters, a bare address of the authenticated domain (news@mail.example.com).
# The mails carry no Reply-To; point the replies of that address nowhere
NEWSLETTER_EMAIL_FROM=
# The secret of the HMAC of the blocklist of the subscription form: base64 or base64url of 32 bytes
# or more (for example `openssl rand -base64 48`). It must differ between the environments (dev and
# prod each have their own) and from NEWSLETTER_LINK_SECRET, and it is never changed after the
# launch: the blocked addresses would stop being found and the blocklist would stop blocking. The
# same secret, under a purpose of its own, makes the hash a blocked account keeps of its address
# (deleted or not), so that the address, written any way, opens no new account: a changed secret
# silently opens every address closed so far
NEWSLETTER_BLOCK_SECRET=
# The secret that signs the tokens of the links of every newsletter: the link "Manage the subscription"
# and the unsubscribe button (the header List-Unsubscribe), each with a mark of its own: base64 or
# base64url of 32 bytes or more. It must differ between the environments and from
# NEWSLETTER_BLOCK_SECRET, and it is never changed after the launch: the links in the mails already
# sent would stop working
NEWSLETTER_LINK_SECRET=
# The newsletters sent in one day, a whole number from 1. Set it under the plan of SendGrid, whose
# limit the mails of orders share (for example 1000 on prod, 100 on dev); what does not fit goes the
# next day
NEWSLETTER_DAILY_LIMIT=
# The minutes a newsletter mail the provider did not take (a busy provider, no answer in time, a
# refusal in a run of refusals that stopped the pass) waits before it is tried again, a whole number
# from 1 to 1440. It is also how long the pass that took the mail keeps it: a pass that died on a mail
# frees it after this time.
NEWSLETTER_RETRY_MINUTES=10
# How many times a newsletter mail is tried before it is given up and counted as rejected, a whole
# number from 1 to 20. A refusal of the provider that will not change (a bad request) gives a mail up
# as soon as the pass knows the fault is the mail's, whatever this is.
NEWSLETTER_MAX_ATTEMPTS=5
# The secret key of the Cloudflare Turnstile widget that checks the captcha on the registration, the
# password reset, the verification mail and the subscription form. The test secret of Cloudflare
# 1x0000000000000000000000000000000AA passes every check (for dev until the frontend has its widget)
TURNSTILE_SECRET_KEY=

# Google OAuth
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=
GOOGLE_STATE_SECRET=

# GitHub OAuth
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
GITHUB_REDIRECT_URI=
GITHUB_STATE_SECRET=

# LinkedIn OAuth
LINKEDIN_CLIENT_ID=
LINKEDIN_CLIENT_SECRET=
LINKEDIN_REDIRECT_URI=
LINKEDIN_STATE_SECRET=

# Stripe (STRIPE_SECRET_KEY must be set and start with sk_, otherwise the app does not start)
STRIPE_SECRET_KEY=sk_test_replace_this_key
# the signing secret of the webhook endpoint: required, the start stops without it in development
# and production (only the tests go without; every stripe event would be refused)
STRIPE_WEBHOOK_SECRET=
# signs the number of an order into the code of the links of withdrawal in the mails (32 characters
# at least): required, the start stops without it in development and production. Use another
# value on dev than on prod, so the codes of prod do not work there. Changing it stops all the
# links sent before
WITHDRAWAL_CODE_SECRET=
# encrypts the secrets of the authenticator apps of the admins and root and signs the ticket
# between the two steps of their login: random bytes in base64 or base64url, 32 or more
# (openssl rand -base64 32); required, the start stops without it in development and production.
# Use another value on dev than on prod. Changing it makes every secret unreadable: each admin and
# root then needs a reset of the second step (docs/two-factor.md)
TWO_FACTOR_SECRET_KEY=
# the terms of the journals in days: npm run journals:cleanup removes the older lines. A positive
# whole number up to 36500, or empty to keep a journal for good. What each journal holds and what
# goes with its old lines: docs/journals.md (the money, the stock and the consents have no term)
JOURNAL_ADMIN_KEEP_DAYS=
JOURNAL_ACCOUNT_KEEP_DAYS=
JOURNAL_SYSTEM_KEEP_DAYS=
JOURNAL_RETURN_KEEP_DAYS=
JOURNAL_ACCESS_KEEP_DAYS=
JOURNAL_PRICE_KEEP_DAYS=

# the currency of the shop, of the prices of the catalog and the one every payment provider charges in,
# required: a code of ISO 4217 in lower case, of a currency with two digits after the point (eur) or
# none (jpy, krw); one of three digits (kwd, bhd) stops the start, and so does another currency once
# money moved in the shop (docs/languages.md, "The currency")
SHOP_CURRENCY=eur

# tests only, the app never reads it: the secret key of a Stripe test sandbox (sk_test_)
# the payment tests pay and refund with; never a live key, the tests stop on any other
STRIPE_TEST_SECRET_KEY=
```
