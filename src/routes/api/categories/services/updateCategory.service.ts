import { Prisma } from '@prisma/client';
import { getPgMessage, tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { assertAdminActor } from '@helpers/roleGuard.js';
import { asTexts, mergeTexts, sameTexts } from '@helpers/texts.js';
import { parseWithdrawalRule } from '@helpers/withdrawal.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';

import {
  AppError,
  BadRequestError,
  ConflictError,
  InternalError,
  NotFoundError,
  isAppError,
} from '@utils/errors.js';

import { normalizeFindCategoryByIdInput, normalizeUpdateCategoryInput } from './helpers/index.js';
import { categoryImageUrlsOf } from './helpers/categories.helper.js';
import { assertOutsideOwnBranch, withdrawalsOfBranch } from './helpers/categoryTree.helper.js';

import type { UpdateCategoryDto, UpdateCategoryResponseDto } from 'types/dto/categories.dto.js';

import type { AuditChange } from '@db/adminAudit.helper.js';

export async function updateCategory({
  categoryId,
  actorId,
  actorRole,
  name,
  slug,
  description,
  parentId,
  withdrawal,
}: UpdateCategoryDto): Promise<UpdateCategoryResponseDto> {
  // validate actor context for rls and admin-only update
  assertAdminActor(actorId, actorRole);

  // normalize and validate id
  const { categoryId: categoryIdRaw } = normalizeFindCategoryByIdInput({ categoryId });

  // normalize and validate provided fields
  const { nameNorm, slugNorm, descriptionNorm, parentIdNorm } = normalizeUpdateCategoryInput({
    name,
    slug,
    description,
    parentId,
  });

  // the rule of withdrawal: one of the rules, null (or empty) to follow the category above
  const withdrawalNorm = parseWithdrawalRule(withdrawal);

  // reject empty patch
  const hasAnyUpdates =
    name !== undefined ||
    slug !== undefined ||
    description !== undefined ||
    parentId !== undefined ||
    withdrawal !== undefined;

  if (!hasAnyUpdates) throw new BadRequestError('NO_FIELDS_TO_UPDATE');

  // block parent self link
  if (parentIdNorm != null && parentIdNorm === categoryIdRaw) {
    throw new BadRequestError('CATEGORY_PARENT_ID_INVALID');
  }

  try {
    const updated = await tx(async (tx) => {
      // set db session context for rls policies
      await setUserContext(tx, { userId: actorId, role: actorRole });

      // load previous state for audit
      const before = await tx.category.findUnique({
        where: { id: categoryIdRaw },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          parentId: true,
          withdrawal: true,
        },
      });
      if (!before) throw new NotFoundError('CATEGORY_NOT_FOUND');

      // the category moves with its whole branch, never inside it
      if (parentIdNorm != null) await assertOutsideOwnBranch(tx, categoryIdRaw, parentIdNorm);

      // build update payload only for provided fields
      const data: Prisma.CategoryUpdateInput = {
        ...(name !== undefined ? { name: mergeTexts(asTexts(before.name), nameNorm!) } : {}),
        ...(slug !== undefined ? { slug: slugNorm! } : {}),
        ...(description !== undefined
          ? {
              description:
                descriptionNorm == null
                  ? Prisma.DbNull
                  : mergeTexts(asTexts(before.description), descriptionNorm),
            }
          : {}),
        ...(parentId !== undefined ? { parentId: parentIdNorm ?? null } : {}),
        ...(withdrawalNorm !== undefined ? { withdrawal: withdrawalNorm } : {}),
      };

      // the rules the products of the branch have before the change, to say how many it moved: a
      // rule sent, or another parent, whose rules the branch inherits now
      const rulesBefore =
        withdrawalNorm !== undefined || parentId !== undefined
          ? await withdrawalsOfBranch(tx, categoryIdRaw)
          : null;

      const after = await tx.category.update({
        where: { id: categoryIdRaw },
        data,
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          parentId: true,
          imageUrl: true,
          withdrawal: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      // build diff list only for fields present in input
      const changes: AuditChange[] = [];

      // the texts are objects of two reads: the same texts are no change
      if (name !== undefined && !sameTexts(asTexts(before.name), asTexts(after.name))) {
        changes.push({ field: 'name', old: before.name, new: after.name });
      }

      if (slug !== undefined && before.slug !== after.slug) {
        changes.push({ field: 'slug', old: before.slug, new: after.slug });
      }

      if (
        description !== undefined &&
        !sameTexts(asTexts(before.description), asTexts(after.description))
      ) {
        changes.push({ field: 'description', old: before.description, new: after.description });
      }

      if (parentId !== undefined && before.parentId !== after.parentId) {
        changes.push({ field: 'parentId', old: before.parentId, new: after.parentId });
      }

      if (withdrawalNorm !== undefined && before.withdrawal !== after.withdrawal) {
        changes.push({ field: 'withdrawal', old: before.withdrawal, new: after.withdrawal });
      }

      // the products of the branch that took another rule by the change
      let affectedProducts: number | undefined;
      if (rulesBefore) {
        const rulesAfter = await withdrawalsOfBranch(tx, categoryIdRaw);
        affectedProducts = [...rulesAfter].filter(
          ([id, rule]) => rulesBefore.get(id) !== rule,
        ).length;
      }

      // the line says it too: how many products the change took to another rule (none moved is no
      // field of the line, the answer says 0)
      if (changes.length && affectedProducts) {
        changes.push({ field: 'affectedProducts', old: null, new: affectedProducts });
      }

      // write admin audit log when something actually changed
      if (changes.length) {
        await writeAdminAuditLog(tx, {
          actorId,
          actorRole,
          entityType: 'category',
          entityId: after.id,
          action: 'CATEGORY_UPDATE',
          event: 'category.update',
          changes,
        });
      }

      return { ...after, affectedProducts };
    });

    return {
      id: updated.id,
      name: asTexts(updated.name) ?? {},
      slug: updated.slug,
      ...(updated.description != null ? { description: asTexts(updated.description)! } : {}),
      ...(updated.parentId != null ? { parentId: updated.parentId } : {}),
      imageUrls: categoryImageUrlsOf(updated.imageUrl),
      withdrawal: updated.withdrawal,
      ...(updated.affectedProducts !== undefined
        ? { affectedProducts: updated.affectedProducts }
        : {}),
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  } catch (err) {
    // the database saw a loop this request alone could not: a move at the same time
    if (getPgMessage(err) === 'CATEGORY_PARENT_CYCLE') {
      throw new ConflictError('CATEGORY_PARENT_CYCLE');
    }

    // map unique slug conflict
    if (typeof err === 'object' && err !== null && 'code' in err && (err as any).code === 'P2002') {
      throw new ConflictError('CATEGORY_SLUG_TAKEN', { field: 'slug' });
    }

    // map invalid parentId foreign key
    if (typeof err === 'object' && err !== null && 'code' in err && (err as any).code === 'P2003') {
      throw new AppError({
        statusCode: 422,
        errorCode: 'CATEGORY_PARENT_NOT_FOUND',
        message: 'Unprocessable Entity',
      });
    }

    // preserve known app errors and map everything else to a generic 500
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'CATEGORIES_UPDATE_UNEXPECTED' }, err);
  }
}
