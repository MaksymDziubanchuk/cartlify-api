import { Prisma } from '@prisma/client';
import { prisma } from '@db/client.js';
import { assertTaxGroupsExist } from './helpers/productTax.helper.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';

import { BadRequestError, InternalError, isAppError } from '@utils/errors.js';
import { assertAdminActor } from '@helpers/roleGuard.js';

import {
  assertCategoryExists,
  assertCodesFree,
  assertValuesAccepted,
  discardMovedImages,
  imagesTxTimeout,
  knownVariantDbError,
  loadValueContext,
  moveStagedImages,
  parseVariantsText,
  planNewVariants,
  readAdminCard,
  repeatedCodes,
  resolveNewVariants,
  stageProductImages,
} from './helpers/index.js';

import { partyConflictOf } from '@routes/api/parties/services/helpers/parties.helper.js';
import {
  assertDocumentsExist,
  replaceProductDocuments,
} from './helpers/productDocuments.helper.js';
import {
  newProductChanges,
  planNewProduct,
  writeNewVariants,
} from './helpers/productCreate.helper.js';
import { newPartyValuesOf, resolveCreateParties } from './helpers/productParties.helper.js';

import type { CreateProductDto, CreateProductResponseDto } from 'types/dto/products.dto.js';
import type { UploadImageResult } from '@providers/files/index.js';

// POST /api/products: a product with its variants and its gallery from one form. The files are the
// gallery of the product (the place of a file is its number in the form); every variant shows some
// of them, with a place of its own for each (`variants`, a JSON list; a picture is named by the
// number of its file). A variant without a picture is VARIANT_IMAGE_REQUIRED, a file that no
// variant shows is GALLERY_IMAGE_UNUSED; a variant that is wrong is named with its error among the
// others (VARIANTS_INVALID). The product, its variants, its pictures and its lines of the admin log
// are written together, or not at all
export async function createProduct(dto: CreateProductDto): Promise<CreateProductResponseDto> {
  const { actorId, actorRole, productId, variants, images, log } = dto;

  // validate actor context for rls and admin-only create
  assertAdminActor(actorId, actorRole);

  // validate the fields of the product itself
  const plan = planNewProduct(dto);
  const { fields } = plan;

  // reject invalid payload when controller sent no uploads
  if (!Array.isArray(images) || images.length === 0) {
    throw new BadRequestError('PRODUCT_IMAGES_REQUIRED');
  }

  // the variants: their fields, their pictures by the number of the file
  const plans = planNewVariants(parseVariantsText(variants), {
    kind: 'files',
    count: images.length,
  });

  // a file that no variant shows is a picture of the gallery nobody can see
  const shown = new Set(plans.flatMap((one) => one.images.map((image) => image.key)));
  const unused = images.map((_, index) => index).filter((index) => !shown.has(index));
  if (unused.length) throw new BadRequestError('GALLERY_IMAGE_UNUSED', { files: unused });

  // the uploads that moved to the paths of the product, for a failure after some of them
  const moved = new Map<string, UploadImageResult>();

  try {
    // create product row, its gallery, its variants, log admin actions and place the images in
    // one tx
    await prisma.$transaction(
      async (tx) => {
        // set db session context for rls policies
        await setUserContext(tx, { userId: actorId, role: actorRole });

        await assertCategoryExists(tx, fields.categoryId);

        // the parties of the directory, a new one added to it here (with a line of its own in the
        // admin log); the rule of the EU is checked on them
        const parties = await resolveCreateParties(tx, plan.parties, { actorId, actorRole });

        // the codes of the variants are free, before anything is written
        await assertCodesFree(tx, plans, { repeated: repeatedCodes(plans) });

        // the values of the characteristics of the variants, each against the directory (read and
        // kept as it is until the end), before anything is written
        const valueCtx = await loadValueContext(
          tx,
          plans.flatMap((one) => one.attributes),
        );
        const resolved = resolveNewVariants(valueCtx, plans);

        // create product row with reserved id from controller flow
        await assertTaxGroupsExist(tx, fields.taxGroupId, fields.taxExceptions);

        const product = await tx.product.create({
          data: {
            id: productId,
            ...fields,
            description: fields.description ?? Prisma.DbNull,
            manufacturerId: parties.manufacturer.id,
            euResponsibleId: parties.euResponsible?.id ?? null,
          },
          select: { id: true },
        });

        // the documents named, which must be in the directory of documents
        await assertDocumentsExist(tx, plan.documentIds);
        await replaceProductDocuments(tx, product.id, plan.documentIds);

        // the gallery: a row for each file, in the order of the form; the files move last
        const staged = await stageProductImages({ tx, productId: product.id, uploads: images });

        // write admin audit log for product create
        await writeAdminAuditLog(tx, {
          actorId,
          actorRole,
          entityType: 'product',
          entityId: product.id,
          action: 'PRODUCT_CREATE',
          event: 'product.create',
          changes: newProductChanges(plan, parties),
        });

        const touched = await writeNewVariants(
          tx,
          { actorId, actorRole },
          { id: product.id, categoryId: fields.categoryId },
          { plans, resolved, staged },
        );

        // the category asks for its required characteristics, and no variant repeats another
        await assertValuesAccepted(tx, touched, { required: true });

        // the uploads move to the paths of the product last, once every row is written
        await moveStagedImages({ tx, staged, moved });

        return product;
        // the moves in the file storage run inside the transaction: it is given time for each file
      },
      { timeout: imagesTxTimeout(images.length) },
    );
  } catch (err) {
    // the uploads that moved before the failure have no row, they go
    await discardMovedImages(moved, log);

    // preserve known app errors and map everything else to a generic 500
    if (isAppError(err)) throw err;

    // a code that another live variant took meanwhile
    const known = await knownVariantDbError(err);
    if (known) throw known;

    // a new party the directory already holds: 409 names it, the request comes again with its id
    for (const values of newPartyValuesOf(plan.parties)) {
      const conflict = await partyConflictOf(err, values);
      if (isAppError(conflict)) throw conflict;
    }

    throw new InternalError({ reason: 'PRODUCTS_CREATE_UNEXPECTED' }, err);
  }

  // the card of an admin: the main variant, the others to switch to, the gallery. The product is
  // written, a failure to read it back leaves its files where they are
  return readAdminCard({ actorId, actorRole }, productId);
}
