# Journals

The shop keeps a journal of everything that happens to it: who did what, what the automation did by
itself, who of the staff saw the data of which person, and how money and goods moved. Every journal
takes lines and gives them back; no role of the app changes or removes a line, the database refuses
it (row level security and a guard trigger on each table). The few changes there are belong to
functions of the database and are named below.

One rule decides where a line goes: **the one who starts an action owns its line**. An action of an
admin or root is a line of the admin log; an action of the automation (a webhook of a provider, a
worker, a task) is a line of the system log. What the database does in the same transaction (the
stock, the state of an order) is part of that line, never a line of its own. Money and stock keep
their own journals of the movement itself, and so do the statements of return of their steps,
whoever took them; a line of the admin or system log says what happened and why.

**Nothing is told twice.** An action that is in several journals tells each only what it is about,
and their lines name each other. An admin closes rows of a statement: the admin log says who did
what with which statement and names the steps (`returnLogIds`), the return log says how they were
closed. A transfer of the money of a statement is one step that names the lines of the money log
(`moneyLogIds`), where the sums, the rows, the state and the reason of a failure are. Only what a
line cannot be read without is in each: the order or the statement, the event, who and when.

No logic of the app reads a journal as state: a count, a time or a mark the app needs lives on the
row it is about (the removals of an account, its last login, the step back of an order, the login
with a recovery code). A journal can therefore lose its old lines without the app changing what it
does.

One exception, by law: the history of the prices of a variant is the state the lowest price of the
30 days before a sale is read from (Omnibus, `salePriorPrice`), and it lives in the log of prices.
Its term therefore never removes the lines that price needs (the log of prices, below).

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
account log and of the lines of a buyer in the return log are emptied after the terms of the privacy
policy (`retentionLoginAddressesDays`, `retentionReturnAddressesDays`).

## The admin log (`admin_audit_log`, `JOURNAL_ADMIN_KEEP_DAYS`)

What the people did: every change an admin or root makes (the catalog, the prices and sales, the
stock, the orders and parcels, the statements of return, the newsletters, the roles and rights of the
admins, the settings of the shop and its logo, the legal documents, the countries and the tax
groups, the close of a chat of the support with how it ended and the note). Nothing of a buyer: the
database refuses a line of any other role, whoever writes it. A transfer the system makes for the
decision of an admin or root (the statements that waited for it) is a line in the name of that
person. A line has the actor, the thing, the action, the event, the changes (`{ field, old, new }`),
the address and the browser of the request.

A line about a statement of return (`return.*`) has the order, the statement (`returnId`) and the
lines of the steps of the action in the return log (`returnLogIds`), nothing more: it still says
who did what with which statement after those lines are gone. A sum root lowered is a line of its
own for each row. A decision on what holds an order (`order.hold_decide`), on money already with the
buyer (`payment.money_decision`) keeps its own changes and names the steps of the statements it
paid.

- Written by: the routes of the admins and root.
- The data of a person in the changes (the photo, the words of a review, the contacts, the recipient
  and the address of a delivery, the note, the parcel) become `anonymized` with the person: at the
  deletion of an account for its own lines, the lines of its reviews taken down and of its chats of
  the support; with the terms of the privacy policy for the lines of its orders (the recipient) and
  the lines that name its statements of return (the note of a decision on what held the order).
- Read by: admins and root (`GET /api/admin/audit-log`); an admin sees the id and the role of root,
  its person (the name, the email, the address, the browser) is hidden.
- What goes with its old lines: who changed what and when, for everything the staff did, with the
  address and the browser they did it from (how a chat of the support ended, its note and who
  closed it stay on the chat itself; the history of a statement of return is in the return log).

## The return log (`return_log`, `JOURNAL_RETURN_KEEP_DAYS`)

Every step of a statement of return, whoever took it: the buyer (from the account or through the
public form), an admin, root, or the system. The card of a statement shows its history from here.
A step that touches several statements is a line of each, about what happened to that one. A line
has the statement, the event, who started it (with the role then; nobody for the system), the
changes (`{ field, old, new }`), and in a line of a buyer the address and the browser (the ones of
the staff are in the admin log).

| Event                                            | The step and what its line says                                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `return.create`                                  | the statement made: the source, the basis, the reason, the items, the statement it extends, whether there are words       |
| `return.units_taken`, `return.units_added`       | a form without the code gave units up, and the new statement of the buyer has them: the items and the other statement     |
| `return.accept`                                  | a form without the code accepted                                                                                          |
| `return.proof_provide`                           | the buyer told of the parcel: the parcel and its carrier                                                                  |
| `return.proof_confirm`                           | the parcel to the shop confirmed: what the buyer paid for it, or the money line of what the shop paid with it             |
| `return.receive`                                 | the result of each row and why it was not accepted; the units only of goods that moved no stock                           |
| `return.split`, `return.split_from`              | units went into a new statement, and the new statement was made of them                                                   |
| `return.shipment_record`                         | a parcel recorded: the direction, the units sent to the buyer, the money line of its cost                                 |
| `return.shipment_cost`, `return.buyer_paid`      | what the shop paid for a parcel (by its money lines); what the buyer paid, as it was and is                               |
| `return.amount_lower`                            | root lowered the sum of a row: as it was and is, the note                                                                 |
| `return.refund`                                  | a transfer started, also of the way back alone                                                                            |
| `return.refund_settled`, `return.refund_failed`  | the money was sent, or the transfer failed (also after it was sent)                                                       |
| `return.money_covered`                           | money the buyer already has (given back by hand, taken by the bank) paid rows or the delivery, or units of a row: no sums |
| `return.refund_outside`, `return.money_received` | money sent to the buyer outside the app, money the buyer gave back outside it                                             |
| `return.close`                                   | rows closed without money: the code, the rows, the note                                                                   |
| `return.finish`, `return.reopen`                 | every row has its result and the statement is over; money of it came back or is owed again and it is open                 |
| `return.order_status`                            | the status of the order changed by a step of the statement                                                                |

The steps of one action are in the order they happened: the step itself, then what followed of it.
A movement of money is named by its lines of the money log (`moneyLogIds`), where its sums, rows,
method, day and note, its state and the reason of its failure are; goods that moved are in the stock
log by the row of the statement (`returnItemId`). The words of the buyer and the number and the
link of a parcel stay on the statement and the parcel only.

**Who started a step.** The signed-in account, with its role. The public form is the buyer of the
order. The money the app sends by itself after a statement of the buyer is the buyer's step, after a
decision of an admin or root it is theirs; what a webhook, a worker or a task does is the system's.
How a transfer ended belongs to the action that learned it: to the person when the provider answered
their request, to the system when it told later. The app says in the transaction whom the system
works for (`setWorksFor`); it is a record only, no right of anybody reads it.

- Written by: the functions of the database that take the steps (`log_return_step`), in the
  transaction of the step. The app itself writes nothing here, and a step undone leaves no line. A
  function that changes a statement and writes no line fails a test that lists them all.
- The address and the browser of the buyer are emptied after `retentionReturnAddressesDays` from the
  closing of the statement, the notes of root become `anonymized` after
  `retentionReturnPersonalDays`. A deleted account stays here by its id only.
- Read by: admins and root (`GET /api/admin/return-log`, taken together by keys at
  `/api/admin/return-log/groups`, the history on the card of a statement); an admin sees the id and
  the role of root, its person is hidden.
- What goes with its old lines: the history on the card of a statement and the record of its steps,
  the ones of the buyer too with what may prove them in a dispute with the buyer or the bank (when
  the statement was made and with what, when the buyer told of the parcel, how the goods were taken
  in, the notes of root). The statement itself stays with its rows, parcels, dates and code, and so
  do the money and the stock logs; the admin log keeps who of the staff did what with the statement
  while its own term lasts. Keep it empty or long enough for the disputes the shop may have.

## The account log (`account_log`, `JOURNAL_ACCOUNT_KEEP_DAYS`)

What happened to the access of an account: a login and how (a password or a provider), a failed one
(a wrong password of an account; the failed logins of an hour on emails no account has are one line
with a count and no email), a logout, a session closed, every session closed, a renewed token that
came back (a theft), the password changed, a link to reset it asked for, the password reset, the
second step of the login set up, moved to a new app, used with a recovery code, renewed, a trusted
browser forgotten, a wrong code, a change of the email asked for, made and taken back. A line has
the account, its email and role then, the address and the browser. An admin sees no line of root
at all, in the list, in its csv and in the count (`total`): a line without its time still stood
between the lines with theirs, so when root logs in is not told. A journal whose lines carry money
of the shop gives an admin without the right of the money those values empty (`null`), in the list
and in its csv, by the event of the line: the cost of a unit in the stock log; what a send cost,
the sums of a compensation, of a refund by hand and of money a carrier paid, and the parts of a
decision on money (`delivery`, `rest` of `payment.money_decision`) in the admin log; the sum of a
row made lower in the return log; the sum of a refund made by hand at the provider in the journal of
the system. The discount of a sale stays: a buyer sees it. The card of what the line is about keeps
them all.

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
the support the worker warned of and closed when the customer gave no answer, a change of the
tax of the shop itself that waited for the orders waiting for their payment and took effect
(`shop_settings.vat_payer_applied`, about the data of the shop). A line about a
statement of return has the statement and the lines of its steps in the return log, a refund that
was settled has the lines of the money log (`moneyLogIds`) and, for a statement, the steps; the
sums, the state and the reason of a failed transfer are in the money log. A whole payment given back
by hand that the system shares among the goods has a line of its own when it paid rows of statements
(`payment.hand_refund_shared`), after the one of the refund. A failure of
the automation is a line with its code; a request from outside refused (a wrong signature, an event
of nothing of the shop) is counted on one line an hour. A failed run of the worker of the money
names the step that failed (`step`). A mail the shop owes a person that nothing sends any more is a
line `mail.failed` (its tries ended, `MAIL_GIVEN_UP`, or it could not be queued,
`MAIL_RETRY_NOT_QUEUED`); a mail of a buyer whose bounce is watched that did not arrive is a line
`mail.bounced` about its order (the kind, the statement, the text of the provider without the
address), and one of its kind that arrived later `mail.bounce_cleared`; three things the automation meets that a person has to look at are
failures too, one line an hour for the same thing (`PAYMENT_KEY_REFUSED`, `DISPUTE_STATE_UNKNOWN`, `PAYMENT_CURRENCY_FOREIGN`,
[Payments](payments.md)). No line names a person or an address. An admin does not see a line about
the account of root (`entityType=user`: a mail to root that did not go would tell when root came in).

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

- Read by: admins and root (`GET /api/admin/price-log`; `productId` gives the history of the price of a product, `variantId`
  of a variant).
- What goes with its old lines: the history of the prices, but never what the lowest price of the
  30 days before a sale (Omnibus) needs. That price is read from this log from the line that tells
  the state those days began with (the start of a sale still on then, else the last change before
  them), so for each variant the term keeps the lines of the last 30 days and every line from the
  earliest such line on, whatever the term is.

## Without a term

- The money log (`money_log`): every movement of money, the books of the shop.
- The stock log (`stock_log`): every change of the stock of a variant.
- The consents (`legal_acceptances`): who accepted which version of the terms and of the contract;
  the proof of the contract and the last version an account accepted. Read by admins and root
  (`GET /api/admin/consent-log`); an admin sees no line of an account that is root now (one that
  accepted as a customer and became root), in the list, its csv and the card of the account: a
  consent given at a login keeps the time of the login.
- The events of the subscriptions to the newsletters (`newsletter_subscription_events`): the proof
  of the consent to the newsletters, cleaned by the terms of the privacy policy
  (`docs/newsletters.md`).
