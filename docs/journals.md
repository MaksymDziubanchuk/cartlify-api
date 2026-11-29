# Journals

The shop keeps a journal of everything that happens to it: who did what, what the automation did by
itself, who of the staff saw the data of which person, and how money and goods moved. Every journal
takes lines and gives them back; no role of the app changes or removes a line, the database refuses
it (row level security and a guard trigger on each table). The few changes there are belong to
functions of the database and are named below.

One rule decides where a line goes: **the one who starts an action owns its line**. An action of a
person (an admin, root, or a buyer's step in a statement of return) is a line of the admin log; an
action of the automation (a webhook of a provider, a worker, a task) is a line of the system log.
What the database does in the same transaction (the stock, the state of an order) is part of that
line, never a line of its own. Money and stock keep their own journals of the movement itself; a
line of the admin or system log says what happened and why.

No logic of the app reads a journal as state: a count, a time or a mark the app needs lives on the
row it is about (the removals of an account, its last login, the step back of an order, the login
with a recovery code). A journal can therefore lose its old lines without the app changing what it
does.

## The terms

Each journal that may be cleaned has a term in days, set in the environment
(`docs/configuration.md`); an empty value keeps the journal for good. `npm run journals:cleanup`
(after `npm run build`) removes the lines older than each term, every journal in a transaction of its
own, and writes one line of the system log with the counts (a journal that failed is a line of its
own). It is meant to run once a day from the service of periodic tasks of the hosting.

The money log, the stock log and the consents have no term: they are the books and the proof of the
contracts.

The personal data in a journal follows the account, not the term: when an account is deleted, its
lines in the account log take the anonymous email of the account, and the text an admin searched in
a list that found the account is emptied in the access log. The address and the browser of the
account log and of the lines of a buyer in the admin log are emptied after the terms of the privacy
policy (`retentionLoginAddressesDays`, `retentionReturnAddressesDays`).

## The admin log (`admin_audit_log`, `JOURNAL_ADMIN_KEEP_DAYS`)

What the people did: every change an admin or root makes (the catalog, the prices and sales, the
stock, the orders and parcels, the statements of return, the newsletters, the roles and rights of the
admins, the settings of the shop and its logo, the legal documents, the countries and the tax
groups, the close of a chat of the support with how it ended and the note), and the steps of a buyer in a statement of return (the statement made through the form or
the order, the proof of the parcel sent back, the money a statement of the buyer sends at once).
A transfer the system makes for the decision of an admin or root (the statements that waited for
it) is a line in the name of that person. A line has the actor, the thing, the action, the
event, the changes (`{ field, old, new }`), the address and the browser of the request.

- Written by: the routes of the admins and root, and the steps of a buyer in a return.
- The data of a person in the changes (the photo, the words of a review, the contacts, the recipient
  and the address of a delivery, the note, the parcel) become `anonymized` with the person: at the
  deletion of an account for its own lines, the lines of its reviews taken down and of its chats of
  the support; with the terms of the privacy policy for the lines of its orders (the recipient) and
  of its statements of return.
- Read by: admins and root (`GET /api/admin/audit-log`); for an admin the data of root are hidden.
- What goes with its old lines: who changed what and when, for everything the staff did (how a
  chat of the support ended, its note and who closed it stay on the chat itself); the
  history shown on the card of a statement of return (its steps come from this log), and with it
  the record of the steps of the buyer, which may be needed in a dispute with the buyer or the bank.

## The account log (`account_log`, `JOURNAL_ACCOUNT_KEEP_DAYS`)

What happened to the access of an account: a login and how (a password or a provider), a failed one
(a wrong password of an account; the failed logins of an hour on emails no account has are one line
with a count and no email), a logout, a session closed, every session closed, a renewed token that
came back (a theft), the password changed, a link to reset it asked for, the password reset, the
second step of the login set up, moved to a new app, used with a recovery code, renewed, a trusted
browser forgotten, a wrong code. A line has the account, its email and role then, the address and
the browser.

- Written by: the functions of the database the login and the routes of the account call.
- Read by: admins and root (`GET /api/admin/account-log`), the person in their export.
- What goes with its old lines: the history of the access of every account (when someone came in,
  from where, the failed tries before a theft). The last login of an account stays on the account.

## The system log (`system_log`, `JOURNAL_SYSTEM_KEEP_DAYS`)

What the automation did by itself: the payments the provider tells (an order paid, a late payment,
a page closed without the money, a refund settled, a refund made by hand at the provider, a dispute
followed, a warning of a fraud, a review), the reservations that ran out, the transfers of the money of statements it starts by itself (after a dispute), the statements of return the system makes by itself (a parcel the
carrier says the buyer refused, a dispute lost, a whole payment given back by hand) with the order
they cancel, the parcels the provider of
the delivery moves on and the ones the worker voids, the receipts the worker sends, the batches of
the events of the mails, the runs of the newsletters and of the terms of the journals, the chats of
the support the worker warned of and closed when the customer gave no answer. A failure of
the automation is a line with its code; a request from outside refused (a wrong signature, an event
of nothing of the shop) is counted on one line an hour. No line names a person or an address.

- Written by: the webhooks, the workers and the tasks, in the transaction of the change.
- Read by: admins and root (`GET /api/admin/system-log`).
- What goes with its old lines: why an order was cancelled by the worker, when a payment, a refund
  or a parcel moved by what a provider said, when a chat of the support was warned of and closed by
  the system, what failed and how often requests were refused. How a chat ended and who closed it
  stay on the chat itself.

## The access log (`person_access_log`, `JOURNAL_ACCESS_KEEP_DAYS`)

Who of the admins and root saw the data of which person, and where. A card (a profile and the lists
it opened, an order, a statement, a chat, a dispute, a document) is one line a day for the admin and
the person, what was seen added to it with its time; a list or a search is one line a day for the
admin, the list and its filter, the people of every page seen added, the text searched kept apart.
The people of an answer are read from it (every `userId`, the buyers of every `orderId`, the account of a line about an account), from the columns of a csv file of a journal too, and from what the path names (the account of a profile, the account of a chat). A free text typed into a filter (a search, an email, a long value) is kept as the text searched, apart from the filter. A line only grows, by the end of its day. People without an account are not written; the own data of
an admin and what a buyer sees of others (a public profile, the author of a review) are not either.
Every route an admin or root reads says in its config what it shows of a person; a test fails on a
route that does not.

- Written by: the answers of the routes of the admins and root, and the socket of the chat: an admin
  or root who joins a chat of a person (`thread:join`) writes the card of the chat, as its route
  does. The event `admin:requested` names only the chat (`{ threadId }`).
- Read by: root only (`GET /api/root/access-log`, `personId` finds a person in their cards and in
  the lists that showed them).
- What goes with its old lines: the answer to "who of the staff saw the data of this person", after
  a leak, on a complaint, when a member of the staff leaves.

## The log of prices (`product_price_change_logs`, `JOURNAL_PRICE_KEEP_DAYS`)

Every change of the price of a variant and of its sales, with who made it.

- Read by: admins and root (`GET /api/admin/price-log`, the history of the price of a product).
- What goes with its old lines: the history of the prices. The lowest price of the 30 days before a
  sale (Omnibus) is read from this log from the line that tells the state those days began with:
  a term shorter than 30 days and the longest sale makes that price wrong.

## Without a term

- The money log (`money_log`): every movement of money, the books of the shop.
- The stock log (`stock_log`): every change of the stock of a variant.
- The consents (`legal_acceptances`): who accepted which version of the terms and of the contract;
  the proof of the contract and the last version an account accepted.
- The events of the subscriptions to the newsletters (`newsletter_subscription_events`): the proof
  of the consent to the newsletters, cleaned by the terms of the privacy policy
  (`docs/newsletters.md`).
