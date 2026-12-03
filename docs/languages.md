# Languages and the currency of the shop

This page explains how a shop prepares itself for a country of its own: the language the shop answers in, the languages it may answer in, the texts of the catalog and of the documents written in several languages, the language a mail, a document and the chat bot use, and the currency. It is written for the owner of the shop and their developers, for a translator, and for the developer of the frontend (the last section). The settings are part of [shop settings](shop-settings.md); the routes and the error codes are also in [API](api.md) and in Swagger (`/documentation`).

The server ships with no language and no currency of its own: root sets the language of the shop, the languages it answers in and the documents' language, and the server is started with the currency of the shop. Nothing is written in a language before root has chosen one.

## The dictionaries and adding a language

The words the server writes itself (mails, documents, the payment page, the fixed answers of the chat bot) come from the dictionaries in `src/locales/`, one file per language, named by its code (`en.json`, `pt-BR.json`, `zh-Hant.json`). The repository holds three: English, Spanish and Ukrainian. **They are examples of the dictionaries, not a promise of three languages**: the owner of the shop may delete the Spanish and the Ukrainian ones, keep them, or add others; a dictionary of a language root never turns on is simply never read.

**English is the one dictionary that must be there** (the server does not start without `en.json`): it is the reference every other dictionary is checked against, the words of a key another dictionary lacks, and the language of the mails of security (a confirmation of an address, a reset of a password, the second step of a login) while root has not set the language of the shop yet.

**Adding a language** is a translation, not a change of code:

1. put a new dictionary next to the others, named by the code of the language, with every key English has (`tests/unit/config/i18nDictionaries.test.ts` checks every key, the `{{marks}}` of each phrase and that no phrase is empty);
2. if its script is not Latin, Greek or Cyrillic, put a font of it in `src/assets/fonts/` (`<Name>-Regular.ttf` and `<Name>-Bold.ttf`, under a licence that allows embedding in a product that is sold, such as OFL-1.1) and name it in the dictionary, `taxDocument.font` (the dictionaries of the repository name `NotoSans`); the PDF of a document is drawn in that font;
3. deploy, and let root turn the language on (`enabledLocales`).

No table, no route and no line of the server names a language by its code; the list root may choose from is the files of the folder (`AVAILABLE_LOCALES`, `src/config/locales.ts`, read at the start).

**The code of a language** is a code of BCP 47 of up to three parts, the language, its script and its region, in their usual case: `uk`, `pt-BR`, `zh-Hant`, `sr-Latn`, `zh-Hant-TW` (`LOCALE_CODE_PATTERN`, `src/config/locales.ts`; the same check is `cartlify.locale_code_valid` in the database). A code given in another case is written in the usual one (`PT-br` is `pt-BR`). A code the shop has no language of is found by its shorter forms: `pt-BR` finds `pt` while only `pt` is on, `zh-Hant-TW` finds `zh-Hant`, then `zh`; a shorter code never finds a longer one (`pt` does not find `pt-BR`).

## The language of the shop and the languages it answers in

Two settings of root, neither with a default:

- `shopLocale`, **the language of the shop**: the language every text of the shop has (a text of the catalog, of a document, of a legal version may not leave it out), the language of a person who has none, and of the documents unless root chose the buyer's;
- `enabledLocales`, **the languages the shop answers in**: the languages a person may be answered in. The language of the shop is one of them (`400 SHOP_LOCALE_NOT_ENABLED` otherwise), each has a dictionary (`400 LOCALE_NOT_SUPPORTED`), and the two are set together the first time (`400 SHOP_LOCALE_REQUIRED`).

**Before root sets the language of the shop** nothing with a text in a language can be written: a category, a product, a characteristic, a legal version, a text setting are refused with `400 SHOP_LOCALE_NOT_SET`, and the alert of the settings root has not set yet names the field (`GET /api/admin/shop-settings/missing`). The mails of security still go out, in English.

**Changing the language of the shop** is allowed only once every text of the shop has a text in the new language: otherwise the write is refused with `400 SHOP_LOCALE_TEXTS_MISSING`, `details` naming the language, the first hundred texts that lack it (`{ entity, id }`, `entity` one of `category`, `product`, `attribute_group`, `attribute`, `attribute_option`, `variant_value`, `legal_document`, `newsletter_campaign`, `shop_country`, `shop_setting`; `id` the id, the code of the country or the key of the setting) and how many there are in all. Of the legal versions only the ones in force are asked (nobody agrees to an older one), of the campaigns of the newsletters the scheduled ones: the subject and every text and title of the blocks, as when a campaign is scheduled. The admin adds the missing language to each (a change that puts in one language keeps the others, see below), root to the legal versions, and root writes the setting again. Once set, the language of the shop is only changed to another: a write that takes it away is `400 SHOP_LOCALE_REQUIRED`. The check and the write take a lock of the language of the shop, so a text written or a campaign scheduled meanwhile waits and is checked against the language in force when it commits.

## Whose language it is

**The language of a request** is the most wanted language of its `Accept-Language` header the shop answers in, by the weights `q` (the order of the header between equal weights; `q=0` and `*` are left out), each code found as above (`requestLocaleOf`, `src/helpers/locale.ts`). The frontend puts there the language the person chose on the page; the server never guesses one of its own. Without a header, or with no language the shop answers in, it is the language of the shop.

**The language of an account** (`locale` of the profile) is saved from:

- **the registration** (`POST /api/auth/register`): the optional `locale` of the body, else the language of the request; one the shop does not answer in is not saved, and the registration is not refused for it;
- **a login with Google, GitHub or LinkedIn**: the language the service gives (Google gives the language of the account, GitHub and LinkedIn give none) while the shop answers in it, else the language of the request; a language saved before is never overwritten;
- **`PATCH /api/users/me`**: the person sets or clears it (`400 LOCALE_INVALID` for a code of a wrong shape or of a language the shop does not answer in).

A guest has no language stored: a guest has no orders and no mails, and the chat bot answers a guest in the language of the request.

**The language a mail, a document of the buyer and the payment page use** (`mailLocaleOf`, `src/helpers/locale.ts`): the language of the account, while the shop answers in it; else the language of the shop; else English (before root set one, or when its dictionary was taken away by a deploy: the alert `shop_locale_missing`). A subscription to the newsletters has a language of its own, by the same rule.

## The texts of several languages

The texts the admin and root write for the buyers are kept in every language they were written in, in one field of each: an object `{ "<code>": "text" }` (a `jsonb` column).

| Where                        | Field                                                                                              |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| category                     | `name`, `description`                                                                              |
| product                      | `description` (the name of a product is one text, the same in every language: a name of the brand) |
| directory of characteristics | `name` of a group, of a characteristic, of a value of its list                                     |
| value of a variant           | a text value of a characteristic                                                                   |
| legal version                | `title`, `content`                                                                                 |
| country of the shop          | `taxNumberLabel`, `exemptionText`                                                                  |
| shop settings                | `sellerTaxIdLabel`, `documentFooter`                                                               |

**Writing.** A request gives a field either as a text, which is the text of the language of the shop, or as an object of languages (`{ "en": "Lamps", "pt-BR": "Lâmpadas" }`). Any code of a language may be a key, also of one the shop does not answer in yet, so the admin may translate ahead and root turns the language on later. The language of the shop is required (`400 TEXT_SHOP_LOCALE_REQUIRED`, `details.locale`); a text is trimmed and a text of blanks is no text (the text of a legal version is kept exactly as it was sent: its sha256 is of those very words). A key that is no code of a language is `400 VALIDATION_ERROR`, in a field of a form (`description[<code>]`) and in the value of a variant `400 LOCALE_INVALID` (`details.locale`).

**Changing.** A `PATCH` puts in or replaces the languages it gives and takes out a language given `null`; the others stay. The language of the shop cannot be taken out (`400 TEXT_SHOP_LOCALE_REQUIRED`). Two fields are replaced whole instead: a text value of a variant (as every value of a variant is) and a text setting (`PUT /api/root/shop-settings/:key`).

**The names of the directory are one in each language**: a group, a characteristic of a group and a value of a characteristic may not share a name in the same language, letter case ignored (`409 ATTRIBUTE_GROUP_NAME_TAKEN`, `ATTRIBUTE_NAME_TAKEN`, `ATTRIBUTE_OPTION_NAME_TAKEN`, `details` naming the one that has it); the same word may stand in two languages.

**Reading.** A buyer and a guest get each text as a string, in the language of the request; a text that has not that language gives the one of the language of the shop. Admin and root get the whole object in the routes where they edit these texts (the directory, the products, the categories, the legal versions of root, the countries, the shop settings), so a form shows every language; everywhere else (orders, journals, reports, the chat) they get a string in the language of the request too.

**Search and order.** A search of the catalog, of the categories, of the directory and of the chat bot finds a text by a word of any of its languages. A list is ordered by the text of the language of the request.

## The name of a variant and the copies of an order

The name of a variant is the name of its product and the values that tell it from its siblings (`Desk lamp — black`), each value in the language of the request, else of the shop. A value of yes/no is the name of its characteristic when yes (`Sealed`) and nothing when no. Only the database makes the name (`cartlify.variant_names`, every language at once).

An order keeps the name of each line in every language the variant had when it was bought (`order_items.productName`); a buyer reads it in the language of the request, a mail in the language of the mail, and the document in its own.

## Documents

`documentLocale`, a setting of root with no default, says what language an invoice and a credit note are made in: `shop`, the language of the shop, or `buyer`, the language of the account of the buyer while the shop answers in it (found by its shorter forms, as everywhere: `es-MX` as `es`), else the language of the shop. It is required once the shop makes invoices (`invoiceMode`): a write that sets `invoiceMode` without it is refused (`INVOICE_SERIES_REQUIRED`, `details.fields`), so no order is paid without its document. The document keeps the language it was made in; a credit note and a receipt take the language of the document they correct or register.

The PDF of a document is drawn in its language: the words from the dictionary, the name of each line and the texts of the seller and of the country in that language (else in the language of the shop), the sums with the code of the currency and its digits written the way the language writes numbers, the dates in the time zone of the shop written the way the language writes dates, in the font the dictionary names; the file names its language for the readers of the screen.

## Legal versions

A version of the terms, of the contract or of the privacy policy holds every language of its text: root publishes it with a title and a text of the same languages (`400 LEGAL_DOCUMENT_LOCALES_MISMATCH` otherwise), the language of the shop among them. A text published is never changed (a correction is a new version), but root may add a language the version has not yet: `POST /api/root/legal-documents/:documentId/locales` with `{ locale, title, content }` (`409 LEGAL_DOCUMENT_LOCALE_TAKEN` for a language it has). The sha256 of a version is one for each language, `{ "<code>": "<hash>" }`.

A buyer reads a version in the language of the request (else of the shop), the answer naming the language shown (`locale`). A consent keeps the language of the text the person was shown, found by the same rule, and the copies of the terms and of the contract the mail of the payment carries are in it, whatever the language of the mail. The admin sees it in the log of consents (`document.locale`, the column `documentLocale` of the CSV) and the person in the export of their data.

## Newsletters

A campaign keeps its own format: a text for each language the admin writes it in (see [newsletters](newsletters.md)); a subscriber gets the text of their language, and the names of the categories and products of its blocks in that language.

## Turning a language off

Root takes a language out of `enabledLocales` with `PUT /api/root/shop-settings` or `PUT /api/root/shop-settings/enabledLocales` (not the language of the shop: `400 SHOP_LOCALE_NOT_ENABLED`). In the same transaction:

- every **account** that is not deleted and has that language is left with none;
- every **subscription to the newsletters** that is not ended is left with none, with a line `locale_reset` in its journal (an ended subscription is the proof of a consent and keeps its language).

They are mailed in the language of the shop from then on. If the step cannot be done the whole write is refused (`500`) and nothing changes. Turning the language on again brings nobody back: each person chooses it again (an account in the profile, a subscription on the page that manages it).

The texts of the catalog keep the language that was turned off; it is simply not shown until root turns it on again. A newsletter keeps its text of that language, which goes out to nobody while it is off (`disabledLocales` of the campaign).

`GET /api/root/shop-settings/locale-counts` answers how many accounts and subscriptions have each language, so the page warns root before the write ("1204 accounts and 760 subscriptions will move to the language of the shop").

## The currency

**The currency of the shop** is the one every sum is in: prices, orders, payments, refunds, documents, reports. It is fixed for the life of a server: `SHOP_CURRENCY` ([configuration](configuration.md)), required (the server does not start without it), a code of ISO 4217 in lower case. The server writes it into the settings at every start, so `GET /api/shop-settings` gives it as `shopCurrency` (root cannot write it, and a `PUT` of the settings read back ignores it).

**Once money moved, the currency cannot change**: the payments taken stay in the currency they were taken in, and a refund of one would be counted in the units of the new one. The server compares `SHOP_CURRENCY` with the currency it wrote before, and with a line already in the money journal it does not start with another. A shop of another currency is a new database.

A currency has two digits after the point, or none: the currencies with no cents (the yen, the won, and the others Stripe takes in whole units, `CURRENCIES_WITHOUT_CENTS`, `src/config/currency.ts`) count every sum in whole units, the database rounds the same way (`cartlify.money_digits`), a schema of a sum takes steps of `1` instead of `0.01`. A mail and a document write a sum with these digits too (`moneyFormat`, `src/helpers/money.ts`): `Intl` has its own, none for the forint or the rupiah. **A currency of three digits** (the dinars of Bahrain, Iraq, Jordan, Kuwait, Libya and Tunisia, the rial of Oman: `CURRENCIES_WITH_THREE_DIGITS`) **is not supported**: the server does not start with one.

**The currency of display** is the frontend's alone: the page may show a price in the currency of the visitor by a rate it keeps itself, but the official steps (the cart, the confirmation, the payment page, the mails, the documents) show the currency of the shop, and every operation is in it.

## Limits

- **Scripts written from right to left** (Arabic, Hebrew) are not supported: the mails and the PDF have no layout for them.
- **The search** finds a part of a text; for a language written without spaces between words it finds any part, word or not.
- **Stripe Checkout** opens in the language of the buyer when it has that language, else in the language of the browser (`auto`); its own words are Stripe's.
- **fiskaly** (the receipts of Spain) registers receipts in euros only; a shop of another currency uses another provider of receipts or none ([taxes](taxes.md)).
- **ShippyPro** quotes its rates and takes the declared value in the currency of the shop; the descriptions of a parcel for the customs are in the language of the shop (a customs office of the shop's country reads it).
- **The words of the chat bot's model** follow the language the customer writes in, not the saved one; its fixed answers (a limit used up, a call for a human) are in the language of the request.

## The dictionaries in detail

A dictionary is flat JSON grouped into namespaces (`verifyEmail`, `orderPaid`, `taxDocument`, `chatBot`, …), each holding `key: phrase` pairs, text only: the layout of a mail stays in its `.html` and `.txt` (`src/services/email/templates/`). A phrase may hold `{{marks}}` filled in by the code, and the forms of a count use the suffixes i18next knows (`_one`, `_few`, `_many`, `_other`), as many as the grammar of the language needs. Phrases many mails share live once under `common`.

Reading a phrase (`t(key, locale, values?)`, `src/config/i18n.ts`) takes the dictionary of the language, else English for a key it lacks; a key no dictionary has throws (`EMAIL_DICTIONARY_KEY_MISSING`). A new mail or phrase adds its key to every dictionary in the same change.

Dates and sums in a mail and on the payment page are written by `Intl` in the language of the recipient (English keeps the day first, `en-GB`); every `<html>` of a mail names its language (`lang`).

## For the frontend

- Send the language the person chose in `Accept-Language` on every request (`uk`, or `uk-UA,uk;q=0.9,en;q=0.5`); the chat bot's socket takes it as `?locale=<code>` in its address, since a page cannot set the headers of a socket.
- `GET /api/shop-settings` gives `shopLocale` (the language to fall back to), `enabledLocales` (the choice of languages to offer), `shopCurrency` (read only), `documentLocale`, and `sellerTaxIdLabel` as a string in the language of the request.
- A form of the admin sends a text field as an object of the languages it edits; a `PATCH` sends only the languages changed, `null` to take one out. The multipart form of a product sends the description as fields `description[<code>]` (`description[en]`, `description[pt-BR]`); a single field `description` is the text of the language of the shop.
- A buyer's page receives strings; an admin's form receives objects. Both shapes are in Swagger for each field.
- Units, yes and no, and the names of the currencies are the frontend's to translate; the server gives codes (`g`, `true`, `EUR`).
- The currency of display: convert on the page, by a rate of the frontend, and say that the payment is in the currency of the shop.
