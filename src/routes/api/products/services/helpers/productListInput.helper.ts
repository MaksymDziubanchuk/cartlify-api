import { BadRequestError, ForbiddenError } from '@utils/errors.js';
import { assertLimit } from '@helpers/assertLimit.js';
import { isDbYear } from '@helpers/dbDate.js';
import {
  parseCharacteristicFilter,
  type CharacteristicFilterEntry,
} from '@helpers/characteristicFilter.js';

import { productViewOf, type ProductView } from './productMapper.helper.js';

import type { ProductsSortField, SortOrder, ReadProductsDto } from 'types/dto/products.dto.js';

// the list of products as it is asked for: the modes and the sorts of each role, and the query
// checked (getAllProducts.helper.ts makes the sql of it)

// A row of the catalog list is a product or a variant.
// - A PRODUCT row (mode 'product'): the query asks nothing about the variants (a category, a
//   search, the rating, the news, the popularity, the sales): one row per product, with its main
//   variant, the lowest and the highest price of its variants, and the free units of them all.
// - A VARIANT row (mode 'variant'): the query asks something of a variant (a price in the sort or
//   in the filter, the sale, the stock of a variant, the shipping data): one row per variant that
//   fits, with that variant.
// The variants a list holds are the ones a buyer sees (alive, with a picture); an admin lists the
// variants that are alive, or every variant of the products that were taken out of the catalog.
// The rows of variants are GROUPS: the variants of one product that have the same value of every
// MAIN characteristic (a colour) are one row, and only the variants that fit the query take part.
// The row has the lowest and the highest price of the group, the free units of its variants and the
// first of them by its place. An admin who sends group=false gets every variant on a row of its own.
export type ListMode = 'product' | 'variant';

// the sorts of a buyer; saleEndsAt and discount give the variants on sale first, the rest by
// popularity; sales counts the units sold in a period
export const BUYER_SORTS: ProductsSortField[] = [
  'createdAt',
  'price',
  'popularity',
  'avgRating',
  'name',
  'saleEndsAt',
  'discount',
  'sales',
  'relevance',
];

// the sorts that are about a variant: they make the rows variants
const VARIANT_SORTS = new Set<ProductsSortField>([
  'price',
  'salePrice',
  'discount',
  'saleEndsAt',
  'stock',
  'totalStock',
  'reservedStock',
  'expiredStock',
]);

// the days the sort by sales counts when no period is asked for, up to the end of today (UTC)
const SALES_DEFAULT_DAYS = 30;

// the period of the sort by sales, [from, to): what is asked for, else the last days up to the end
// of today; a period that is no period is a bad request
function salesPeriodOf(from: Date | undefined, to: Date | undefined) {
  const broken = (date: Date | undefined) =>
    date !== undefined && (Number.isNaN(date.getTime()) || !isDbYear(date));
  if (broken(from) || broken(to)) throw new BadRequestError('SALES_PERIOD_INVALID');

  const endOfToday = new Date();
  endOfToday.setUTCHours(24, 0, 0, 0);
  const end = to ?? endOfToday;
  const start = from ?? new Date(end.getTime() - SALES_DEFAULT_DAYS * 86_400_000);
  if (start.getTime() >= end.getTime()) throw new BadRequestError('SALES_PERIOD_INVALID');

  return { salesFrom: start, salesTo: end };
}

export type ProductListQuery = {
  view: ProductView;
  mode: ListMode;
  limit: number;
  sort: ProductsSortField;
  order: SortOrder;
  search?: string | undefined;
  categoryIds?: number[] | undefined;
  // the categories with their whole branch (the default), or only the products of each itself
  branch: boolean;
  // only these products (no route takes it: the newsletters read a block of products by hand)
  productIds?: number[] | undefined;
  // the price of a variant: what a buyer pays now, the usual price for an admin
  minPrice?: number | undefined;
  maxPrice?: number | undefined;
  // every role: true lists only deleted products, false only the products that are not deleted
  deleted: boolean;
  // some free units (a product row: some variant of it has them)
  inStock?: boolean | undefined;
  // an admin, a flag: at most this many free units of a variant
  maxStock?: number | undefined;
  // an admin, a flag: the variants that lack the weight or the sizes
  withoutShippingData?: boolean | undefined;
  // an admin, the flags that find the gaps of the catalog. By a property of a variant (the rows are
  // variants): a characteristic its category requires is missing, no weight, one of the three sizes
  // missing, no barcode, no picture bound
  missingRequired?: boolean | undefined;
  withoutWeight?: boolean | undefined;
  withoutDimensions?: boolean | undefined;
  withoutBarcode?: boolean | undefined;
  withoutImages?: boolean | undefined;
  // by a property of a product (the rows stay products): true the products a buyer does not see,
  // false the ones he sees; the products that have a variant taken out of sale
  hiddenFromBuyers?: boolean | undefined;
  hasDeletedVariants?: boolean | undefined;
  // an admin: the products of a manufacturer, of a person responsible in the EU, and the products
  // that hold a document of the directory
  manufacturerId?: number | undefined;
  euResponsibleId?: number | undefined;
  documentId?: number | undefined;
  // the sort by sales counts the orders paid in [salesFrom, salesTo)
  salesFrom?: Date | undefined;
  salesTo?: Date | undefined;
  // an admin: true lists only the variants with a sale that is on, false only the products or
  // variants without one, undefined does not filter; a buyer: undefined, the sale does not filter
  onSale?: boolean | undefined;
  popularityOverridden?: boolean | undefined;
  // the entries of the filter by characteristics (`f`); a filter makes the rows variants
  characteristics?: CharacteristicFilterEntry[] | undefined;
  // an admin, a flag: false lists every variant on a row of its own (the rows are variants)
  group?: boolean | undefined;
  // the rows are variants and the variants of a product with the same main characteristics are
  // merged into one row (a buyer always, an admin unless group is false)
  grouped?: boolean | undefined;
  cursor?: string | undefined;
};

// a field only the products of a flag have: a sort by it comes with the flag
const SORT_FLAGS: Partial<
  Record<ProductsSortField, { flag: 'deleted' | 'onSale' | 'popularityOverridden'; code: string }>
> = {
  deletedAt: { flag: 'deleted', code: 'SORT_DELETED_AT_REQUIRES_DELETED' },
  saleEndsAt: { flag: 'onSale', code: 'SORT_SALE_ENDS_AT_REQUIRES_ON_SALE' },
  salePrice: { flag: 'onSale', code: 'SORT_SALE_PRICE_REQUIRES_ON_SALE' },
  discount: { flag: 'onSale', code: 'SORT_DISCOUNT_REQUIRES_ON_SALE' },
  popularityOverride: {
    flag: 'popularityOverridden',
    code: 'SORT_POPULARITY_OVERRIDE_REQUIRES_OVERRIDDEN',
  },
  popularityOverrideUntil: {
    flag: 'popularityOverridden',
    code: 'SORT_POPULARITY_OVERRIDE_REQUIRES_OVERRIDDEN',
  },
};

// the flags of an admin that find the gaps of the catalog, by what they are about. A flag about a
// variant makes the rows variants, one about a product leaves them products. Each is a flag in the
// sense of the others (the sale and the override do not filter next to it), and a buyer may not use
// it: FILTER_FORBIDDEN, as for group=false
const VARIANT_GAP_FLAGS = [
  'missingRequired',
  'withoutWeight',
  'withoutDimensions',
  'withoutBarcode',
  'withoutImages',
] as const;

type VariantGapFlag = (typeof VARIANT_GAP_FLAGS)[number];

const PRODUCT_GAP_FLAGS = ['hiddenFromBuyers', 'hasDeletedVariants'] as const;

const PARTY_FILTERS = ['manufacturerId', 'euResponsibleId', 'documentId'] as const;

// a row is a variant when the query asks anything of a variant (a sort, a filter of the price, the
// sale, the stock of a variant, its shipping data or its characteristics, the wish of an admin to
// see every variant); otherwise a row is a product
export function listModeOf(
  q: Pick<
    ProductListQuery,
    | 'sort'
    | 'minPrice'
    | 'maxPrice'
    | 'onSale'
    | 'maxStock'
    | 'withoutShippingData'
    | 'characteristics'
    | 'group'
    | VariantGapFlag
  >,
): ListMode {
  const aboutVariant =
    VARIANT_SORTS.has(q.sort) ||
    q.minPrice !== undefined ||
    q.maxPrice !== undefined ||
    q.onSale === true ||
    q.maxStock !== undefined ||
    q.withoutShippingData === true ||
    VARIANT_GAP_FLAGS.some((flag) => q[flag] === true) ||
    (q.characteristics?.length ?? 0) > 0 ||
    q.group === false;

  return aboutVariant ? 'variant' : 'product';
}

// normalize dto for findAll: a buyer sorts by BUYER_SORTS and uses no flag of an admin; an admin
// sorts by anything, a field only some products have with their flag
export function normalizeFindAllProductsInput(dto: ReadProductsDto): ProductListQuery {
  const view = productViewOf(dto.actorRole);
  const limit = assertLimit(dto.limit ?? 20);

  // the syntax of the filter by characteristics; the database tells the rest (the service)
  const entries = parseCharacteristicFilter(dto.f);
  const characteristics = entries.length ? entries : undefined;

  const search =
    typeof dto.search === 'string' && dto.search.trim() ? dto.search.trim() : undefined;

  // a search puts the best match first unless another sort is asked for
  const sort: ProductsSortField = (dto.sort ??
    (search ? 'relevance' : 'popularity')) as ProductsSortField;
  const order: SortOrder = dto.order === 'asc' ? 'asc' : 'desc';
  if (sort === 'relevance' && !search) throw new BadRequestError('SORT_RELEVANCE_REQUIRES_SEARCH');

  // a sent category filter with no valid id must not turn into "every product";
  // the controller drops invalid ids, so ?categoryIds=0 arrives here as an empty list
  const categoryIds = Array.isArray(dto.categoryIds)
    ? dto.categoryIds.filter((n) => Number.isInteger(n) && n > 0)
    : undefined;
  if (categoryIds && !categoryIds.length) throw new BadRequestError('CATEGORY_IDS_INVALID');

  // the same for the products named: ids that are no ids must not turn into "every product"
  const productIds = Array.isArray(dto.productIds)
    ? dto.productIds.filter((n) => Number.isInteger(n) && n > 0)
    : undefined;
  if (productIds && !productIds.length) throw new BadRequestError('PRODUCT_IDS_INVALID');

  const minPrice = dto.minPrice != null ? Number(dto.minPrice) : undefined;
  const maxPrice = dto.maxPrice != null ? Number(dto.maxPrice) : undefined;

  // validate price range
  if (minPrice != null && (!Number.isFinite(minPrice) || minPrice < 0)) {
    throw new BadRequestError('MIN_PRICE_INVALID');
  }
  if (maxPrice != null && (!Number.isFinite(maxPrice) || maxPrice < 0)) {
    throw new BadRequestError('MAX_PRICE_INVALID');
  }
  if (minPrice != null && maxPrice != null && minPrice > maxPrice) {
    throw new BadRequestError('PRICE_RANGE_INVALID');
  }

  const inStock = typeof dto.inStock === 'boolean' ? dto.inStock : undefined;
  const maxStock =
    typeof dto.maxStock === 'number' && Number.isInteger(dto.maxStock) && dto.maxStock >= 0
      ? dto.maxStock
      : undefined;

  // a flag is on only when it is true: false, or anything else, is no flag
  const deleted = dto.deleted === true;
  const onSale = dto.onSale === true;
  const popularityOverridden = dto.popularityOverridden === true;
  const withoutShippingData = dto.withoutShippingData === true;
  // group is a flag of an admin only when it is false: the default is the groups of a buyer
  const group = dto.group === false ? false : undefined;

  // the flags of the gaps are on only when they are true (hiddenFromBuyers answers false too: the
  // products a buyer sees); the filters by a party or a document are ids
  const flagOn = (value: unknown) => (value === true ? true : undefined);
  const idOf = (value: unknown) =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
  const gaps = {
    missingRequired: flagOn(dto.missingRequired),
    withoutWeight: flagOn(dto.withoutWeight),
    withoutDimensions: flagOn(dto.withoutDimensions),
    withoutBarcode: flagOn(dto.withoutBarcode),
    withoutImages: flagOn(dto.withoutImages),
    hasDeletedVariants: flagOn(dto.hasDeletedVariants),
    hiddenFromBuyers: typeof dto.hiddenFromBuyers === 'boolean' ? dto.hiddenFromBuyers : undefined,
    manufacturerId: idOf(dto.manufacturerId),
    euResponsibleId: idOf(dto.euResponsibleId),
    documentId: idOf(dto.documentId),
  };

  // normalize cursor
  const cursor = typeof dto.cursor === 'string' && dto.cursor ? dto.cursor : undefined;

  const branch = dto.branch !== false;

  const base = {
    view,
    limit,
    sort,
    order,
    search,
    categoryIds,
    branch,
    productIds,
    minPrice,
    maxPrice,
    inStock,
    characteristics,
    ...(sort === 'sales' ? salesPeriodOf(dto.salesFrom, dto.salesTo) : {}),
  };

  if (view === 'buyer') {
    // deleted products are for admin and root only
    if (deleted) throw new ForbiddenError('DELETED_PRODUCTS_FORBIDDEN');
    if (onSale) throw new ForbiddenError('FILTER_FORBIDDEN', { filter: 'onSale' });
    if (popularityOverridden) {
      throw new ForbiddenError('FILTER_FORBIDDEN', { filter: 'popularityOverridden' });
    }
    if (maxStock !== undefined)
      throw new ForbiddenError('FILTER_FORBIDDEN', { filter: 'maxStock' });
    if (withoutShippingData) {
      throw new ForbiddenError('FILTER_FORBIDDEN', { filter: 'withoutShippingData' });
    }
    if (group === false) throw new ForbiddenError('FILTER_FORBIDDEN', { filter: 'group' });
    // a buyer sees what he sees: hiddenFromBuyers=false is his list, true is a filter of an admin
    for (const flag of [...VARIANT_GAP_FLAGS, ...PRODUCT_GAP_FLAGS]) {
      if (gaps[flag] === true) throw new ForbiddenError('FILTER_FORBIDDEN', { filter: flag });
    }
    for (const filter of PARTY_FILTERS) {
      if (gaps[filter] !== undefined) throw new ForbiddenError('FILTER_FORBIDDEN', { filter });
    }
    if (!BUYER_SORTS.includes(sort)) throw new ForbiddenError('SORT_FORBIDDEN', { sort });

    // a buyer sees every variant of the catalog, on sale or not
    const mode = listModeOf(base);
    return { ...base, mode, grouped: mode === 'variant', deleted: false, cursor };
  }

  // only the products of a flag have the field, the list of a flag sorts by it
  const needed = SORT_FLAGS[sort];
  if (needed && !{ deleted, onSale, popularityOverridden }[needed.flag]) {
    throw new BadRequestError(needed.code);
  }

  // without any flag an admin gets the plain products: not deleted, without a sale and without an
  // override that are on (a product has a sale when a variant of it has one). With a flag only its
  // condition counts, the other marks do not filter; the deleted products stay out without their
  // flag. Few free units are a flag too: the stock of every variant of the catalog
  const anyFlag =
    deleted ||
    onSale ||
    popularityOverridden ||
    maxStock !== undefined ||
    withoutShippingData ||
    Object.values(gaps).some((value) => value !== undefined);

  const query = {
    ...base,
    maxStock,
    withoutShippingData: withoutShippingData || undefined,
    ...gaps,
    deleted,
    onSale: anyFlag ? onSale || undefined : false,
    popularityOverridden: anyFlag ? popularityOverridden || undefined : false,
    group,
    cursor,
  };

  const mode = listModeOf(query);
  return { ...query, mode, grouped: mode === 'variant' && group !== false };
}
