import { Prisma } from '@prisma/client';

import { prisma } from '@db/client.js';
import { textInSql } from '@helpers/texts.js';
import type { WithdrawalRuleName } from '@helpers/withdrawal.js';
import { BadRequestError, InternalError, isAppError } from '@utils/errors.js';
import { decodeCursor, encodeCursor } from '@helpers/codeCursor.js';
import { assertLimit } from '@helpers/assertLimit.js';

import { categoryResponseOf } from './helpers/categories.helper.js';

import type { FindAllCategoriesDto, CategoriesListResponseDto } from 'types/dto/categories.dto.js';

const mapCategoryRowToResponse = categoryResponseOf;

export async function findAllCategories(
  dto: FindAllCategoriesDto,
): Promise<CategoriesListResponseDto> {
  // normalize query inputs into stable primitives
  const limit = assertLimit(dto.limit ?? 50);

  const cursor =
    typeof dto.cursor === 'string' && dto.cursor.trim() ? dto.cursor.trim() : undefined;
  const search =
    typeof dto.search === 'string' && dto.search.trim() ? dto.search.trim() : undefined;

  const parentId =
    dto.parentId != null
      ? (() => {
          const n = Number(dto.parentId);
          if (!Number.isInteger(n) || n <= 0)
            throw new BadRequestError('CATEGORY_PARENT_ID_INVALID');
          return n;
        })()
      : undefined;

  // the key of the order and of the cursor: the name in the language of the request (else of the
  // shop), small letters, then the id; a search finds a word in any language of the name, or in the slug
  const keyOf = Prisma.sql`lower(${textInSql(Prisma.sql`c.name`)})`;

  const cRaw = cursor ? decodeCursor(cursor) : undefined;
  const c =
    cRaw && typeof cRaw.v === 'string' && cRaw.v.length
      ? { id: cRaw.id, name: cRaw.v }
      : cRaw
        ? (() => {
            throw new BadRequestError('CURSOR_INVALID');
          })()
        : undefined;

  const pattern = search ? `%${search.replace(/[\\%_]/g, (s) => `\\${s}`)}%` : null;

  try {
    // fetch one extra row to detect next page
    const rows = await prisma.$queryRaw<
      {
        id: number;
        name: unknown;
        key: string;
        slug: string;
        description: unknown;
        parentId: number | null;
        imageUrl: string | null;
        withdrawal: WithdrawalRuleName | null;
        createdAt: Date;
        updatedAt: Date;
      }[]
    >`
      select c.id, c.name, ${keyOf} as key, c.slug, c.description, c."parentId", c."imageUrl",
             c.withdrawal, c."createdAt", c."updatedAt"
      from cartlify.categories as c
      where true
        ${parentId != null ? Prisma.sql`and c."parentId" = ${parentId}` : Prisma.empty}
        ${pattern ? Prisma.sql`and (cartlify.texts_search(c.name) ilike ${pattern} or c.slug ilike ${pattern})` : Prisma.empty}
        ${c ? Prisma.sql`and (${keyOf}, c.id) < (${c.name}, ${c.id})` : Prisma.empty}
      order by ${keyOf} desc, c.id desc
      limit ${limit + 1}
    `;

    // compute next cursor using last item of the current page
    const hasNext = rows.length > limit;
    const pageRows = hasNext ? rows.slice(0, limit) : rows;
    const last = pageRows.length ? pageRows[pageRows.length - 1] : null;

    return {
      items: pageRows.map((row) => mapCategoryRowToResponse(row, dto.view)),
      limit,
      ...(hasNext && last ? { nextCursor: encodeCursor({ id: last.id, v: last.key }) } : {}),
    };
  } catch (err) {
    // keep app errors unchanged and wrap unknown failures
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'CATEGORIES_FIND_ALL_UNEXPECTED' }, err);
  }
}
