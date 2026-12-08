import type { FastifySchema } from 'fastify';

import { openApiSecurity } from '@config/openapi.js';
import { withOpenApiSecurity, withOpenApiSecurityFor } from '@helpers/withOpenApiSecurity.js';
import { withOpenApiTag } from '@helpers/withOpenApiTag.js';

// Schema for the versions in force
const getCurrentLegalDocumentsSchema = {
  operationId: 'getCurrentLegalDocuments',
  summary: 'Get the terms, the contract and the privacy policy in force',
  description:
    'The latest version of the terms, of the contract and of the privacy policy, each with its ' +
    'text and the sha256 of it; a kind root has not published yet is left out, and then nothing ' +
    'of it is to accept. A contract also gives the days to withdraw, where the goods go back and ' +
    'who pays for it (`contract`), a privacy policy the days each kind of personal data is kept ' +
    '(`retention`); the page shows these numbers. A customer accepts the terms and the contract; ' +
    'the privacy policy only informs. Everybody reads them, a guest too: the registration page ' +
    'shows them.',

  response: {
    200: {
      description: 'The versions in force.',
      $ref: 'legalDocumentsCurrentResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the versions.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const getLegalDocumentSchema = {
  operationId: 'getLegalDocument',
  summary: 'Get a version of the terms, of the contract or of the privacy policy',
  description: 'Any version by its id, one no longer in force too: what a customer accepted then.',

  params: { $ref: 'legalDocumentParamsSchema#' },

  response: {
    200: {
      description: 'The version with its text.',
      $ref: 'legalDocumentSchema#',
    },
    404: {
      description: 'No version with this id (LEGAL_DOCUMENT_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the version.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for what the customer accepted
const getLegalAcceptanceStatusSchema = {
  operationId: 'getLegalAcceptanceStatus',
  summary: 'Get what I accepted',
  description:
    'The versions in force of the terms and of the contract, the version of each kind the ' +
    'customer accepted last and the kinds still to accept (`required`). The customer accepts at the registration; an account made ' +
    'by a provider, or a new version root published, needs POST /api/legal/acceptances before ' +
    'an order is confirmed.',

  response: {
    200: {
      description: 'What the customer accepted.',
      $ref: 'legalAcceptanceStatusSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the consents.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const acceptLegalDocumentsSchema = {
  operationId: 'acceptLegalDocuments',
  summary: 'Accept the versions in force',
  description:
    'Keeps the consent of the customer to each version named, with the address and the browser ' +
    'of the request; a version the customer accepted already is not kept again.',

  body: { $ref: 'legalAcceptBodySchema#' },

  response: {
    200: {
      description: 'What the customer accepted now.',
      $ref: 'legalAcceptanceStatusSchema#',
    },
    400: {
      description: 'No list, an id twice or not a whole number (VALIDATION_ERROR).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: 'A version that is not there (LEGAL_DOCUMENT_NOT_FOUND, `details.documentIds`).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'A version that is no longer in force, or one of a kind nobody accepts, the privacy ' +
        'policy (LEGAL_VERSION_OUTDATED, `details.current` the versions in force `{ id, kind, ' +
        'version, title }`): the page shows them and the customer accepts again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while keeping the consent.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const taggedLegalSchemas = withOpenApiTag(
  {
    getCurrentLegalDocumentsSchema,
    getLegalDocumentSchema,
    getLegalAcceptanceStatusSchema,
    acceptLegalDocumentsSchema,
  },
  'legal',
);

// the consents need the session of the customer, the versions are public
export const legalSchemas = withOpenApiSecurityFor(
  taggedLegalSchemas,
  openApiSecurity.accessTokenCookie,
  ['getLegalAcceptanceStatusSchema', 'acceptLegalDocumentsSchema'],
);

// Schema for publishing a version (root)
const postRootLegalDocumentSchema = {
  operationId: 'publishLegalDocument',
  summary: 'Publish a version of the terms, of the contract or of the privacy policy',
  description:
    'Publishes the next version of the kind, in force at once. The terms and the contract are ' +
    'accepted by every customer: an order is confirmed only by a customer who accepted them. A ' +
    'contract carries `contract` (the days to withdraw, 14 at least, where the goods go back, ' +
    'who pays the carrier for it): an order keeps the days and the payer of the contract in ' +
    'force at its confirmation. A privacy policy carries `retention` (how long each kind of ' +
    'personal data is kept, in days): the cleanups of the data read these terms, and nobody ' +
    'accepts the policy. Its text should also say what the newsletters keep: the admins who ' +
    'run them see the emails of the subscribers, the list of the addresses the form refuses ' +
    '(a person said the address is not theirs, or an admin added it) is kept as hashes with ' +
    'no term until an admin removes a record, and the proof of the consent and the rows of ' +
    'the mails of a campaign are kept for `newsletterConsentDays` and ' +
    '`newsletterRecipientsDays`, `taxDocumentsDays`, `unverifiedAccountsDays` (an account never ' +
    'confirmed), `blockedEmailsDays` (the hash of the address of a blocked account that was ' +
    'deleted). The terms carry neither. The database numbers the versions of each ' +
    'kind and keeps the sha256 of the text; nobody changes or takes a version away, the next one ' +
    'replaces it. The text of the version an order is confirmed with goes to the buyer as a file ' +
    'of the mail of the payment, the copy of the contract: the terms and the contract together ' +
    'have to give what a buyer must have in it, the right to withdraw within 14 days, how to ' +
    'withdraw and return the goods and who pays for the return, and the model withdrawal form.',

  body: {
    $ref: 'legalDocumentPublishBodySchema#',
    examples: [
      {
        kind: 'privacy',
        title: 'Privacy policy',
        content: 'What the shop keeps about you, why, and for how long.',
        retention: {
          loginAddressesDays: 90,
          guestDataDays: 180,
          deletedChatsDays: 30,
          returnAddressesDays: 1095,
          returnPersonalDays: 3650,
          recipientDays: 3650,
          newsletterConsentDays: 3650,
          newsletterRecipientsDays: 365,
          taxDocumentsDays: 3650,
          unverifiedAccountsDays: 30,
          blockedEmailsDays: 1825,
        },
      },
    ],
  },

  response: {
    201: {
      description: 'The version published.',
      $ref: 'legalDocumentSchema#',
    },
    400: {
      description:
        'A kind there is not, a title or a text too long or empty, a number of days out of range ' +
        '(VALIDATION_ERROR); a title, a text or an address of spaces only (LEGAL_DOCUMENT_EMPTY); ' +
        'a contract without `contract` or a privacy policy without `retention` ' +
        '(LEGAL_DOCUMENT_FIELDS_REQUIRED, `details.fields`); the fields of another kind ' +
        '(LEGAL_DOCUMENT_FIELDS_UNEXPECTED, `details.fields`); a title and a text of other ' +
        'languages (LEGAL_DOCUMENT_LOCALES_MISMATCH, `details`: `title`, `content`); one without ' +
        'the language of the shop (TEXT_SHOP_LOCALE_REQUIRED), any before root sets one ' +
        '(SHOP_LOCALE_NOT_SET); the tax documents kept fewer days than the bound of the law the ' +
        'server is given, RETENTION_TAX_DOCUMENTS_MIN_DAYS (LEGAL_RETENTION_BELOW_MINIMUM, ' +
        '`details`: `field`, `minimum`).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while publishing the version.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const postRootLegalDocumentLocaleSchema = {
  operationId: 'addLegalDocumentLocale',
  summary: 'Give a version a language more',
  description:
    'Adds the title and the text of a language to a version root published (docs/languages.md): ' +
    'a person reads a version in the language of the request when it has it, else in the language ' +
    'of the shop. A language the version has keeps its texts as published: a correction is a new ' +
    'version, a consent names the language it was given in. Writes a line to the admin log ' +
    '(legal.document_add_locale).',
  params: { $ref: 'legalDocumentParamsSchema#' },
  body: {
    $ref: 'legalDocumentLocaleBodySchema#',
    examples: [
      { locale: 'es', title: 'Condiciones', content: 'Lo que la tienda promete y lo que pide.' },
    ],
  },
  response: {
    200: { description: 'The version with every language.', $ref: 'legalDocumentSchema#' },
    400: {
      description:
        'A code that is no language, a title or a text too long (VALIDATION_ERROR); a title or a ' +
        'text of spaces only (LEGAL_DOCUMENT_EMPTY); an old version without the language of the ' +
        'shop, which takes that one first (TEXT_SHOP_LOCALE_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: 'LEGAL_DOCUMENT_NOT_FOUND: no version of this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'LEGAL_DOCUMENT_LOCALE_TAKEN: the version has the language already (`details.locale`).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while adding the language.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const getRootLegalDocumentsSchema = {
  operationId: 'listLegalDocuments',
  summary: 'List every version of the terms, of the contract and of the privacy policy',
  description: 'Every version, the latest first, without its text, with who published it.',

  querystring: { $ref: 'legalDocumentsHistoryQuerySchema#' },

  response: {
    200: {
      description: 'A page of versions.',
      $ref: 'legalDocumentsHistoryResponseSchema#',
    },
    400: {
      description: 'A kind there is not, a limit out of range (VALIDATION_ERROR); CURSOR_INVALID.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while listing the versions.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

export const rootLegalSchemas = withOpenApiSecurity(
  withOpenApiTag(
    { postRootLegalDocumentSchema, postRootLegalDocumentLocaleSchema, getRootLegalDocumentsSchema },
    'root',
  ),
  openApiSecurity.accessTokenCookie,
);
