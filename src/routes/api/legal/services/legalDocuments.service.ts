import { Prisma } from '@prisma/client';

import env from '@config/env.js';

import { prisma, tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { decodeCursor, encodeCursor } from '@helpers/codeCursor.js';
import { normalizeLocaleCode } from '@helpers/profileText.js';
import { asTexts, textsOf, type Texts, type TextsInput } from '@helpers/texts.js';
import { BadRequestError, ConflictError, NotFoundError } from '@utils/errors.js';

import {
  currentDocuments,
  legalDocumentOf,
  legalDocumentSelect,
} from './helpers/legalDocuments.helper.js';

import type {
  ContractTermsDto,
  LegalDocumentDto,
  LegalDocumentKind,
  LegalDocumentsHistoryResponseDto,
  PrivacyRetentionDto,
} from 'types/dto/legal.dto.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

// the versions of the terms, of the contract and of the privacy policy of the shop. Root publishes
// a version (POST /api/root/legal-documents) and reads the history; everybody reads the versions
// in force and any version by its id. A version is never changed: the next one replaces it, the
// database numbers it and keeps the sha256 of its text (db/05)

type Actor = { actorId: UserId; actorRole: Role };

type KindFields = Pick<
  Prisma.LegalDocumentUncheckedCreateInput,
  | 'withdrawalDays'
  | 'returnAddress'
  | 'returnShippingPaidBy'
  | 'retentionLoginAddressesDays'
  | 'retentionGuestDataDays'
  | 'retentionDeletedChatsDays'
  | 'retentionReturnAddressesDays'
  | 'retentionReturnPersonalDays'
  | 'retentionRecipientDays'
  | 'retentionNewsletterConsentDays'
  | 'retentionNewsletterRecipientsDays'
  | 'retentionTaxDocumentsDays'
  | 'retentionUnverifiedAccountsDays'
  | 'retentionBlockedEmailsDays'
>;

// the columns a kind keeps beside its text (db/06): a contract the three of the contract, a privacy
// policy the eight terms of keeping personal data, the terms none. A kind without its own fields, or
// with the fields of another, is refused; the address loses the spaces at its edges
export function kindFieldsOf(args: {
  kind: LegalDocumentKind;
  contract?: ContractTermsDto | undefined;
  retention?: PrivacyRetentionDto | undefined;
}): KindFields {
  const { kind, contract, retention } = args;

  const required = kind === 'contract' ? 'contract' : kind === 'privacy' ? 'retention' : null;
  const given = [contract ? 'contract' : null, retention ? 'retention' : null].filter(
    (name): name is string => name !== null,
  );

  if (required && !given.includes(required)) {
    throw new BadRequestError('LEGAL_DOCUMENT_FIELDS_REQUIRED', { kind, fields: [required] });
  }
  const unexpected = given.filter((name) => name !== required);
  if (unexpected.length) {
    throw new BadRequestError('LEGAL_DOCUMENT_FIELDS_UNEXPECTED', { kind, fields: unexpected });
  }
  // a term with a bound of the law below which no policy keeps the data (the env of the server)
  const minimum = env.RETENTION_TAX_DOCUMENTS_MIN_DAYS;
  if (retention && retention.taxDocumentsDays < minimum) {
    throw new BadRequestError('LEGAL_RETENTION_BELOW_MINIMUM', {
      field: 'taxDocumentsDays',
      minimum,
    });
  }

  if (contract) {
    const returnAddress = contract.returnAddress.trim();
    if (!returnAddress) throw new BadRequestError('LEGAL_DOCUMENT_EMPTY');

    return {
      withdrawalDays: contract.withdrawalDays,
      returnAddress,
      returnShippingPaidBy: contract.returnShippingPaidBy,
    };
  }

  if (retention) {
    return {
      retentionLoginAddressesDays: retention.loginAddressesDays,
      retentionGuestDataDays: retention.guestDataDays,
      retentionDeletedChatsDays: retention.deletedChatsDays,
      retentionReturnAddressesDays: retention.returnAddressesDays,
      retentionReturnPersonalDays: retention.returnPersonalDays,
      retentionRecipientDays: retention.recipientDays,
      retentionNewsletterConsentDays: retention.newsletterConsentDays,
      retentionNewsletterRecipientsDays: retention.newsletterRecipientsDays,
      retentionTaxDocumentsDays: retention.taxDocumentsDays,
      retentionUnverifiedAccountsDays: retention.unverifiedAccountsDays,
      retentionBlockedEmailsDays: retention.blockedEmailsDays,
    };
  }

  return {};
}

// the title loses the spaces at its edges, the text stays as it was sent; neither is spaces only
export async function publishLegalDocument(
  args: Actor & {
    kind: LegalDocumentKind;
    // of several languages (src/helpers/texts.ts): the same languages in both
    title: TextsInput;
    content: TextsInput;
    contract?: ContractTermsDto | undefined;
    retention?: PrivacyRetentionDto | undefined;
  },
): Promise<LegalDocumentDto> {
  const blank = (value: TextsInput) =>
    typeof value === 'string' ? !value.trim() : Object.values(value).every((text) => !text.trim());
  if (blank(args.title) || blank(args.content)) throw new BadRequestError('LEGAL_DOCUMENT_EMPTY');
  const title = textsOf(args.title);
  // the text is kept as it was sent: its sha256 is of the words the buyer is shown
  const content = textsOf(args.content, { asSent: true });
  if (!sameLocales(title, content)) {
    throw new BadRequestError('LEGAL_DOCUMENT_LOCALES_MISMATCH', {
      title: Object.keys(title).sort(),
      content: Object.keys(content).sort(),
    });
  }
  const fields = kindFieldsOf(args);

  const row = await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: args.actorRole });
    const created = await db.legalDocument.create({
      data: {
        kind: args.kind,
        title,
        content,
        publishedById: Number(args.actorId),
        ...fields,
        // both come from the database
        version: 0,
        sha256: {},
      },
      select: legalDocumentSelect,
    });
    // the line names the version; its text and its terms are the row itself
    await writeAdminAuditLog(db, {
      actorId: args.actorId,
      actorRole: args.actorRole,
      entityType: 'legal_document',
      entityId: created.id,
      action: 'LEGAL_DOCUMENT_PUBLISH',
      event: 'legal.document_publish',
      changes: [
        { field: 'kind', old: null, new: created.kind },
        { field: 'version', old: null, new: created.version },
      ],
    });
    return created;
  });

  return legalDocumentOf(row, 'admin');
}

const sameLocales = (a: Texts, b: Texts) =>
  JSON.stringify(Object.keys(a).sort()) === JSON.stringify(Object.keys(b).sort());

// a language more for a version root published (docs/languages.md): the title and the text of it; a
// language the version has keeps its texts, a correction is a new version (the guard of the table,
// legal_documents_update_columns, db/05). The consents to the version stay: they name the language
// they were given in
export async function addLegalDocumentLocale(
  args: Actor & { documentId: number; locale: string; title: string; content: string },
): Promise<LegalDocumentDto> {
  const locale = normalizeLocaleCode(args.locale);
  if (!locale) throw new BadRequestError('LOCALE_INVALID');
  const title = args.title.trim();
  const content = args.content;
  if (!title || !content.trim()) throw new BadRequestError('LEGAL_DOCUMENT_EMPTY');

  const row = await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: args.actorRole });
    // two languages added at once go one after another: the second is added to the texts the
    // first left
    await db.$queryRaw`
      select id from cartlify.legal_documents where id = ${args.documentId} for update
    `;
    const before = await db.legalDocument.findUnique({
      where: { id: args.documentId },
      select: legalDocumentSelect,
    });
    if (!before)
      throw new NotFoundError('LEGAL_DOCUMENT_NOT_FOUND', { documentId: args.documentId });
    if (locale in (asTexts(before.content) ?? {})) {
      throw new ConflictError('LEGAL_DOCUMENT_LOCALE_TAKEN', { locale });
    }

    const updated = await db.legalDocument.update({
      where: { id: before.id },
      data: {
        title: { ...asTexts(before.title), [locale]: title },
        content: { ...asTexts(before.content), [locale]: content },
      },
      select: legalDocumentSelect,
    });
    await writeAdminAuditLog(db, {
      actorId: args.actorId,
      actorRole: args.actorRole,
      entityType: 'legal_document',
      entityId: before.id,
      action: 'OTHER',
      event: 'legal.document_add_locale',
      changes: [{ field: 'locale', old: null, new: locale }],
    });
    return updated;
  });

  return legalDocumentOf(row, 'admin');
}

// every version, the latest first, without the texts
export async function listLegalDocuments(
  args: Actor & {
    kind?: LegalDocumentKind | undefined;
    limit: number;
    cursor?: string | undefined;
  },
): Promise<LegalDocumentsHistoryResponseDto> {
  const after = args.cursor ? decodeCursor(args.cursor).id : undefined;
  const where: Prisma.LegalDocumentWhereInput = {
    ...(args.kind ? { kind: args.kind } : {}),
    ...(after !== undefined ? { id: { lt: after } } : {}),
  };

  const rows = await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: args.actorRole });
    return db.legalDocument.findMany({
      where,
      orderBy: { id: 'desc' },
      take: args.limit + 1,
      select: {
        id: true,
        kind: true,
        version: true,
        title: true,
        sha256: true,
        createdAt: true,
        publishedBy: { select: { id: true, name: true, email: true, deletedAt: true } },
      },
    });
  });

  const page = rows.slice(0, args.limit);
  const last = page[page.length - 1];

  return {
    items: page.map((row) => ({
      id: row.id,
      kind: row.kind as LegalDocumentKind,
      version: row.version,
      title: asTexts(row.title) ?? {},
      sha256: asTexts(row.sha256) ?? {},
      publishedAt: row.createdAt.toISOString(),
      publishedBy: {
        id: row.publishedBy.id,
        name: row.publishedBy.name,
        // a deleted account keeps what it published, not its address
        email: row.publishedBy.deletedAt ? null : row.publishedBy.email,
      },
    })),
    nextCursor: rows.length > args.limit && last ? encodeCursor({ id: last.id, v: null }) : null,
  };
}

// the latest version of each kind, terms first; none before root publishes one
export async function getCurrentLegalDocuments(): Promise<{ items: LegalDocumentDto[] }> {
  const rows = await tx((db) => currentDocuments(db));
  return { items: rows.map((row) => legalDocumentOf(row)) };
}

export async function getLegalDocument(documentId: number): Promise<LegalDocumentDto> {
  const row = await prisma.legalDocument.findUnique({
    where: { id: documentId },
    select: legalDocumentSelect,
  });
  if (!row) throw new NotFoundError('LEGAL_DOCUMENT_NOT_FOUND', { documentId });

  return legalDocumentOf(row);
}
