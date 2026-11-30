import { prisma } from '@db/client.js';
import { visibleVariantWhere } from '@routes/api/products/services/helpers/variant.helper.js';
import { shopSettings } from '@config/shopSettings.js';
import { requestLocale } from '@helpers/locale.js';
import { requestText } from '@helpers/texts.js';
import { categoryImageUrlsOf } from './helpers/categories.helper.js';
import { InternalError } from '@utils/errors.js';

import type { CategoryTreeNodeDto, CategoryTreeResponseDto } from 'types/dto/categories.dto.js';
import type { CategoryId } from 'types/ids.js';

// the whole tree of the categories for the menu of the catalog: each category with the ones right
// below it, by name, and the products of the catalog of its whole branch, the ones the catalog
// lists: the ones that are not deleted and have a variant a buyer sees (alive, with a picture).
// Every role reads the categories, the products and the variants (db/03), so the tree is the same
// for everyone
export async function getCategoryTree(): Promise<CategoryTreeResponseDto> {
  try {
    const [categories, counts] = await prisma.$transaction([
      prisma.category.findMany({
        select: { id: true, name: true, slug: true, parentId: true, imageUrl: true },
        orderBy: [{ id: 'asc' }],
      }),
      prisma.product.groupBy({
        by: ['categoryId'],
        where: { deletedAt: null, variants: { some: visibleVariantWhere } },
        _count: { _all: true },
      }),
    ]);

    const own = new Map(counts.map((row) => [row.categoryId, row._count._all]));

    // the names in the language of the request; the rows by them (then by id), so the children of
    // each category come by name too
    const locale = requestLocale() ?? shopSettings().shopLocale ?? undefined;
    const named = categories.map((row) => ({ ...row, name: requestText(row.name) ?? '' }));
    named.sort((x, y) => x.name.localeCompare(y.name, locale) || x.id - y.id);
    const nodes = new Map<number, CategoryTreeNodeDto>(
      named.map((row) => [
        row.id,
        {
          id: row.id as CategoryId,
          name: row.name,
          slug: row.slug,
          imageUrls: categoryImageUrlsOf(row.imageUrl),
          productCount: 0,
          children: [],
        },
      ]),
    );

    // the rows come by name, so the children of each category come by name too
    const top: CategoryTreeNodeDto[] = [];
    for (const row of named) {
      const parent = row.parentId === null ? undefined : nodes.get(row.parentId);
      (parent ? parent.children : top).push(nodes.get(row.id)!);
    }

    // the products of a branch: its own and the ones of each category below it
    const countBranch = (node: CategoryTreeNodeDto): number => {
      node.productCount =
        (own.get(node.id) ?? 0) + node.children.reduce((sum, child) => sum + countBranch(child), 0);
      return node.productCount;
    };
    top.forEach(countBranch);

    return { items: top };
  } catch (err) {
    throw new InternalError({ reason: 'CATEGORIES_TREE_UNEXPECTED' }, err);
  }
}
