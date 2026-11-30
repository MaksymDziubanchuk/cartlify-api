import { BadRequestError } from '@utils/errors.js';
import { toNumberSafe, toStringSafe } from '@helpers/safeNormalizer.js';
import { assertAdminActor } from '@helpers/roleGuard.js';
import { shownText, textsOf, type TextsInput, type TextsPatch } from '@helpers/texts.js';

import { fileStorage } from '@providers/files/index.js';

import type { WithdrawalRuleName } from '@helpers/withdrawal.js';
import type { CategoryResponseDto } from 'types/dto/categories.dto.js';
import type { ProductImagesUrls } from 'types/dto/products.dto.js';
import type { Role } from 'types/user.js';
import type { UserId } from 'types/ids.js';

// the sizes of the picture of a category, null for a category without one (or with an address that
// is no picture of ours)
export const categoryImageUrlsOf = (imageUrl: string | null): ProductImagesUrls | null =>
  imageUrl && fileStorage.isOwnUrl(imageUrl) ? fileStorage.imageUrls(imageUrl, 'product') : null;

// the answer for a row of a category: the nullable columns are left out, the picture is its sizes
export function categoryResponseOf(
  row: {
    id: number;
    name: unknown;
    slug: string;
    description: unknown;
    parentId: number | null;
    imageUrl: string | null;
    withdrawal: WithdrawalRuleName | null;
    createdAt: Date;
    updatedAt: Date;
  },
  view: 'buyer' | 'admin' = 'admin',
): CategoryResponseDto {
  const description = shownText(row.description, view);
  return {
    id: row.id as any,
    name: shownText(row.name, view) ?? '',
    slug: row.slug,
    ...(description ? { description } : {}),
    ...(row.parentId != null ? { parentId: row.parentId as any } : {}),
    imageUrls: categoryImageUrlsOf(row.imageUrl),
    withdrawal: row.withdrawal,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function slugifyLoose(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

export function normalizeFindCategoryByIdInput(dto: { categoryId: unknown }) {
  // normalize and validate category id
  const categoryId = toNumberSafe(dto.categoryId);
  if (categoryId == null || !Number.isInteger(categoryId) || categoryId <= 0) {
    throw new BadRequestError('CATEGORY_ID_INVALID');
  }

  return { categoryId };
}

export function normalizeCreateCategoryInput(args: {
  name: unknown;
  slug: unknown;
  description?: unknown;
  parentId?: unknown;
}) {
  // the required name, of several languages (src/helpers/texts.ts)
  if (typeof args.name === 'string' && !args.name.trim()) {
    throw new BadRequestError('CATEGORY_NAME_INVALID');
  }
  const nameNorm = textsOf(args.name as TextsInput);

  // normalize required slug
  const slugRaw = toStringSafe(args.slug);
  const slugTrim = typeof slugRaw === 'string' ? slugRaw.trim() : '';
  if (!slugTrim.length) throw new BadRequestError('CATEGORY_SLUG_INVALID');

  const slugNorm = slugifyLoose(slugTrim);
  if (!slugNorm.length) throw new BadRequestError('CATEGORY_SLUG_INVALID');

  // the optional description; an empty one is none
  const descriptionNorm =
    args.description == null || (typeof args.description === 'string' && !args.description.trim())
      ? null
      : textsOf(args.description as TextsInput);

  // normalize optional parent id
  const parentIdRaw = args.parentId != null ? toNumberSafe(args.parentId) : undefined;
  if (args.parentId != null) {
    if (parentIdRaw == null || !Number.isInteger(parentIdRaw) || parentIdRaw <= 0) {
      throw new BadRequestError('CATEGORY_PARENT_ID_INVALID');
    }
  }

  return {
    nameNorm,
    slugNorm,
    descriptionNorm,
    parentIdNorm: parentIdRaw ?? null,
  };
}

export function normalizeUpdateCategoryInput(args: {
  name?: unknown;
  slug?: unknown;
  description?: unknown;
  parentId?: unknown;
}) {
  // normalize optional scalars; the texts are merged with the ones of the category when written
  // (updateCategory.service.ts, mergeTexts)
  const slugRaw = args.slug !== undefined ? toStringSafe(args.slug) : undefined;
  const nameNorm = args.name as TextsPatch | undefined;

  const slugTrim = typeof slugRaw === 'string' ? slugRaw.trim() : undefined;
  const slugNorm = slugTrim !== undefined ? slugifyLoose(slugTrim) : undefined;

  // null or an empty text takes the description out
  const descriptionNorm =
    args.description === null || (typeof args.description === 'string' && !args.description.trim())
      ? null
      : (args.description as TextsPatch | undefined);

  // normalize optional parent id with explicit clear
  const parentIdNorm =
    args.parentId === null
      ? null
      : args.parentId !== undefined
        ? toNumberSafe(args.parentId)
        : undefined;

  // validate optional name
  if (
    args.name !== undefined &&
    (args.name === null || (typeof args.name === 'string' && !args.name.trim()))
  ) {
    throw new BadRequestError('CATEGORY_NAME_INVALID');
  }

  // validate optional slug
  if (args.slug !== undefined) {
    if (!slugTrim || !slugTrim.length) throw new BadRequestError('CATEGORY_SLUG_INVALID');
    if (!slugNorm || !slugNorm.length) throw new BadRequestError('CATEGORY_SLUG_INVALID');
  }

  // validate optional parent id
  if (args.parentId !== undefined && args.parentId !== null) {
    if (parentIdNorm == null || !Number.isInteger(parentIdNorm) || parentIdNorm <= 0) {
      throw new BadRequestError('CATEGORY_PARENT_ID_INVALID');
    }
  }

  return {
    nameNorm,
    slugNorm,
    descriptionNorm,
    parentIdNorm,
  };
}

export function normalizeDeleteCategoryInput(args: {
  categoryId: unknown;
  actorId: unknown;
  actorRole: Role;
}) {
  // validate actor context for admin-only action
  assertAdminActor(args.actorId, args.actorRole);

  // normalize and validate category id
  const categoryId = toNumberSafe(args.categoryId);
  if (categoryId == null || !Number.isInteger(categoryId) || categoryId <= 0) {
    throw new BadRequestError('CATEGORY_ID_INVALID');
  }

  return {
    categoryId,
    actorId: args.actorId as UserId,
    actorRole: args.actorRole as Role,
  };
}
