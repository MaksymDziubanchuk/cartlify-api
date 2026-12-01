import { normalizeHsCode, normalizeOriginCountry } from '@helpers/customs.js';
import { normalizeWarnings } from '@helpers/party.js';
import { parseWithdrawalRule } from '@helpers/withdrawal.js';

import { readDocumentIds } from './productDocuments.helper.js';
import { planCreateParties, type resolveCreateParties } from './productParties.helper.js';
import { normalizeCreateProductInput } from './products.helpers.js';
import { normalizeTaxExceptions, normalizeTaxGroupId } from './productTax.helper.js';
import { writeValues, type ResolvedValue } from './variantValues.helper.js';
import { type TouchedVariant } from './variantAcceptance.helper.js';
import { logVariant, newVariantChanges } from './variantWrite.helper.js';

import type { AuditChange } from '@db/adminAudit.helper.js';
import type { Prisma } from '@prisma/client';
import type { CreateProductDto } from 'types/dto/products.dto.js';
import type { StagedImage } from './productImages.helper.js';
import type { NewVariantPlan } from './variantInput.helper.js';

// the fields of a new product (not its variants and pictures), every one checked
export function planNewProduct({
  name,
  description,
  manufacturerId,
  manufacturer,
  euResponsibleId,
  euResponsible,
  warnings,
  hsCode,
  originCountry,
  taxGroupId,
  taxExceptions,
  withdrawal,
  documentIds,
  categoryId,
  stock,
}: CreateProductDto) {
  // normalize and validate required scalar fields
  // a stock sent is refused: a new product has none, it comes with a delivery
  const { nameNorm, descriptionNorm, categoryIdRaw } = normalizeCreateProductInput({
    name,
    description,
    categoryId,
    stock,
  });
  // a new product names its manufacturer and who answers for it in the EU (GPSR): parties of the
  // directory by their ids, or new ones by their values
  const partiesPlan = planCreateParties({
    manufacturerId,
    manufacturer,
    euResponsibleId,
    euResponsible,
  });
  const warningsNorm = normalizeWarnings(warnings);
  // what customs need of it, both optional
  const hsCodeNorm = normalizeHsCode(hsCode);
  const originCountryNorm = normalizeOriginCountry(originCountry);
  // the tax group and the classes of the countries, none when not sent
  const taxGroupIdNorm = normalizeTaxGroupId(taxGroupId) ?? null;
  const taxExceptionsNorm = normalizeTaxExceptions(taxExceptions) ?? {};
  // the rule of withdrawal of its own, none when the field is empty or not sent
  const withdrawalNorm = parseWithdrawalRule(withdrawal) ?? null;
  // the documents of the directory the product names, in their order
  const documentIdsNorm = readDocumentIds(documentIds) ?? [];

  return {
    fields: {
      name: nameNorm,
      description: descriptionNorm ?? null,
      categoryId: categoryIdRaw,
      warnings: warningsNorm,
      hsCode: hsCodeNorm,
      originCountry: originCountryNorm,
      taxGroupId: taxGroupIdNorm,
      taxExceptions: taxExceptionsNorm,
      withdrawal: withdrawalNorm,
    },
    parties: partiesPlan,
    documentIds: documentIdsNorm,
  };
}

type NewProduct = ReturnType<typeof planNewProduct>;

// what the line of the admin log says of a new product: of the optional fields, the ones it has
export const newProductChanges = (
  { fields, documentIds }: NewProduct,
  parties: Awaited<ReturnType<typeof resolveCreateParties>>,
): AuditChange[] => [
  { field: 'name', old: null, new: fields.name },
  { field: 'description', old: null, new: fields.description },
  { field: 'categoryId', old: null, new: fields.categoryId },
  { field: 'manufacturerId', old: null, new: parties.manufacturer.id },
  ...(parties.euResponsible
    ? [{ field: 'euResponsibleId', old: null, new: parties.euResponsible.id }]
    : []),
  ...(fields.warnings ? [{ field: 'warnings', old: null, new: fields.warnings }] : []),
  ...(fields.hsCode ? [{ field: 'hsCode', old: null, new: fields.hsCode }] : []),
  ...(fields.originCountry
    ? [{ field: 'originCountry', old: null, new: fields.originCountry }]
    : []),
  ...(fields.taxGroupId ? [{ field: 'taxGroupId', old: null, new: fields.taxGroupId }] : []),
  ...(Object.keys(fields.taxExceptions).length
    ? [{ field: 'taxExceptions', old: null, new: fields.taxExceptions }]
    : []),
  ...(fields.withdrawal ? [{ field: 'withdrawal', old: null, new: fields.withdrawal }] : []),
  ...(documentIds.length ? [{ field: 'documentIds', old: null, new: documentIds }] : []),
];

// the variants of a new product: they take the places 1, 2, ... in the order of the list, each
// with its pictures of the gallery, its values and its line of the admin log
export async function writeNewVariants(
  tx: Prisma.TransactionClient,
  actor: Pick<CreateProductDto, 'actorId' | 'actorRole'>,
  product: { id: number; categoryId: number },
  variants: {
    plans: readonly NewVariantPlan[];
    resolved: readonly ResolvedValue[][];
    staged: readonly StagedImage[];
  },
): Promise<TouchedVariant[]> {
  const { plans, resolved, staged } = variants;
  const touched: TouchedVariant[] = [];
  for (const [index, plan] of plans.entries()) {
    const position = index + 1;
    const refs = plan.images.map((image) => ({
      imageId: staged[image.key]!.id,
      position: image.position,
    }));

    const variant = await tx.productVariant.create({
      data: {
        productId: product.id,
        position,
        price: plan.price,
        sku: plan.sku,
        barcode: plan.barcode,
        ...plan.shipping,
        images: { create: refs },
      },
      select: { id: true },
    });

    const valueChanges = await writeValues(tx, variant.id, new Map(), resolved[index]!);
    touched.push({
      variantId: variant.id,
      productId: product.id,
      categoryId: product.categoryId,
      ref: { index },
    });

    await logVariant(tx, actor, {
      event: 'variant.create',
      variantId: variant.id,
      changes: [...newVariantChanges(product.id, position, plan, refs), ...valueChanges],
    });
  }

  return touched;
}
