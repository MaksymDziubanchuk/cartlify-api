import type { Prisma, PrismaClient } from '@prisma/client';

import { requestLocale } from '@helpers/locale.js';
import { asTexts, textOf, type Texts } from '@helpers/texts.js';
import type { VariantValueDto } from 'types/dto/variants.dto.js';

type DbClient = Pick<Prisma.TransactionClient, '$queryRaw'> | PrismaClient;

// what a variant is called and by which characteristics it differs from the others of its product,
// in one language
export type VariantNameInfo = { name: string; values: VariantValueDto[] };

type NameRow = {
  variant_id: number;
  name: Texts;
  values: { attributeId: number; name: Texts; value: Texts | string | boolean }[];
};

// The names of variants, with the values that tell them apart, in one query: cartlify.variant_names
// (db/05) is the one rule of the name, the order items copy the very same one at the confirmation,
// so what the card shows and what an order keeps agree. The database gives every language; this
// gives the one asked (the language of the request being answered unless told), the language of the
// shop for a part with no text in it. A variant that is not there is left out of the map
export async function variantNamesOf(
  db: DbClient,
  variantIds: readonly number[],
  locale: string | null = requestLocale(),
): Promise<Map<number, VariantNameInfo>> {
  const ids = [...new Set(variantIds)];
  if (!ids.length) return new Map();

  const rows = await db.$queryRaw<NameRow[]>`
    select variant_id, name, "values" from cartlify.variant_names(${ids}::int[])
  `;

  return new Map(
    rows.map((row) => [
      row.variant_id,
      {
        name: textOf(asTexts(row.name), locale) ?? '',
        values: row.values.map((one) => ({
          attributeId: one.attributeId,
          name: textOf(asTexts(one.name), locale) ?? '',
          value:
            typeof one.value === 'object' ? (textOf(asTexts(one.value), locale) ?? '') : one.value,
        })),
      },
    ]),
  );
}
