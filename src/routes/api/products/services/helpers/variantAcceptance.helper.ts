import { Prisma } from '@prisma/client';
import { requiredAttributesOf } from '@routes/api/attributes/services/helpers/categorySet.helper.js';
import { shopText } from '@helpers/texts.js';
import { BadRequestError, ConflictError } from '@utils/errors.js';

type Tx = Prisma.TransactionClient;

// the rules over the whole product: what the variants touched have to be at the end of a change,
// with the values written

// the variant of a request the rule is about: a variant that is not written yet is named by its
// place in the request (`index`), one that is there by its id
export type VariantRef = { index: number } | { variantId: number };

export type TouchedVariant = {
  variantId: number;
  productId: number;
  categoryId: number;
  ref: VariantRef;
};

// What a request that wrote values leaves the variants it touched with. The characteristics the
// category of the product asks (its own and its parents') must each have a value, so a variant of a
// category that asks for the colour is never left without one: 400 ATTRIBUTE_REQUIRED (details:
// `attributes` the missing ones, `variants` each variant with its `attributeIds`). A requirement
// added to the category later breaks no variant: only a variant whose values were written is
// checked (required: false skips it, for a restore). Then no live variant of the product has the
// same values of all the characteristics as another (409 VARIANT_DUPLICATE). Called after the rows
// are written, in the transaction that holds the lock of the product: it throws, the transaction
// rolls back
export async function assertValuesAccepted(
  tx: Tx,
  touched: readonly TouchedVariant[],
  opts: { required: boolean; single?: boolean },
): Promise<void> {
  if (!touched.length) return;

  if (opts.required) await assertRequired(tx, touched);
  await assertNoDuplicates(tx, touched, opts.single ?? false);
}

async function assertRequired(tx: Tx, touched: readonly TouchedVariant[]): Promise<void> {
  const rows = await tx.variantAttributeValue.findMany({
    where: { variantId: { in: touched.map((item) => item.variantId) } },
    select: { variantId: true, attributeId: true },
  });
  const held = new Map<number, Set<number>>();
  for (const row of rows) {
    const set = held.get(row.variantId) ?? new Set<number>();
    held.set(row.variantId, set);
    set.add(row.attributeId);
  }

  const requiredOf = new Map<number, Array<{ id: number; name: string }>>();
  const missingAttributes = new Map<number, string>();
  const variants: Array<VariantRef & { attributeIds: number[] }> = [];

  for (const item of touched) {
    if (!requiredOf.has(item.categoryId)) {
      requiredOf.set(item.categoryId, await requiredAttributesOf(tx, item.categoryId));
    }

    const missing = requiredOf
      .get(item.categoryId)!
      .filter((attribute) => !held.get(item.variantId)?.has(attribute.id));
    if (!missing.length) continue;

    for (const attribute of missing) missingAttributes.set(attribute.id, attribute.name);
    variants.push({ ...item.ref, attributeIds: missing.map((attribute) => attribute.id) });
  }

  if (variants.length) {
    throw new BadRequestError('ATTRIBUTE_REQUIRED', {
      attributes: [...missingAttributes]
        .sort(([a], [b]) => a - b)
        .map(([id, name]) => ({ id, name })),
      variants,
    });
  }
}

// the values of a variant as one text that two variants share only when they have the same values
// of all the characteristics (rows in the order of the characteristic and of the value)
const signatureOf = (
  rows: ReadonlyArray<{
    attributeId: number;
    textValue: Prisma.JsonValue;
    numberValue: Prisma.Decimal | null;
    boolValue: boolean | null;
    optionId: number | null;
  }>,
): string =>
  JSON.stringify(
    rows.map((row) => [
      row.attributeId,
      row.textValue !== null
        ? ['t', shopText(row.textValue)]
        : row.numberValue !== null
          ? ['n', new Prisma.Decimal(row.numberValue).toFixed()]
          : row.boolValue !== null
            ? ['b', row.boolValue]
            : ['o', row.optionId],
    ]),
  );

async function assertNoDuplicates(
  tx: Tx,
  touched: readonly TouchedVariant[],
  single: boolean,
): Promise<void> {
  const refOf = new Map(touched.map((item) => [item.variantId, item.ref]));
  const byProduct = new Map<number, TouchedVariant[]>();
  for (const item of touched) {
    byProduct.set(item.productId, [...(byProduct.get(item.productId) ?? []), item]);
  }

  const entries: Array<VariantRef & { sameAs: VariantRef[] }> = [];
  let first: number | undefined;

  for (const [productId, items] of [...byProduct].sort(([a], [b]) => a - b)) {
    const live = await tx.productVariant.findMany({
      where: { productId, deletedAt: null },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    const rows = await tx.variantAttributeValue.findMany({
      where: { variantId: { in: live.map((row) => row.id) } },
      select: {
        variantId: true,
        attributeId: true,
        textValue: true,
        numberValue: true,
        boolValue: true,
        optionId: true,
      },
      orderBy: [{ variantId: 'asc' }, { attributeId: 'asc' }, { optionId: 'asc' }],
    });

    const rowsOf = new Map<number, typeof rows>();
    for (const row of rows) rowsOf.set(row.variantId, [...(rowsOf.get(row.variantId) ?? []), row]);

    const signatures = new Map(live.map((row) => [row.id, signatureOf(rowsOf.get(row.id) ?? [])]));
    const sharing = new Map<string, number[]>();
    for (const [id, signature] of signatures) {
      sharing.set(signature, [...(sharing.get(signature) ?? []), id]);
    }

    for (const item of items) {
      const signature = signatures.get(item.variantId);
      if (signature === undefined) continue;

      const peers = sharing.get(signature)!.filter((id) => id !== item.variantId);
      if (!peers.length) continue;

      first ??= peers.find((id) => !refOf.has(id)) ?? peers[0];
      entries.push({
        ...item.ref,
        sameAs: peers.map((id) => refOf.get(id) ?? { variantId: id }),
      });
    }
  }

  if (entries.length) {
    throw new ConflictError('VARIANT_DUPLICATE', {
      ...(single && first !== undefined ? { variantId: first } : {}),
      variants: entries,
    });
  }
}
