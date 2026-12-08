import { WITHDRAWAL_RULES } from '@helpers/withdrawal.js';
import { idPathParam, MAX_ID } from '@schemas/idPathParam.js';
import { shownTextSchema, textsInputSchema } from '@schemas/textsFields.js';

// a plain text, not an enum: a rule there is not is WITHDRAWAL_RULE_INVALID
const withdrawalBodyField = {
  type: ['string', 'null'],
  description:
    `The rule of withdrawal its products follow: ${WITHDRAWAL_RULES.join(', ')} ` +
    '(WITHDRAWAL_RULE_INVALID for any other). Empty or null gives it up: the category follows the ' +
    'one above it, and the products are allowed by default.',
} as const;

// the id of a parent category, a whole number in the range of the ids of postgres
const parentIdField = {
  type: 'integer',
  minimum: 1,
  maximum: MAX_ID,
  description: `The parent category, a whole number from 1 to ${MAX_ID}.`,
} as const;

export const categoriesGetQuerySchema = {
  $id: 'categoriesGetQuerySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description: 'The most rows a page holds, from 1 to 100.',
    },
    cursor: {
      type: 'string',
      minLength: 1,
      pattern: '^[A-Za-z0-9_-]+$',
      description: 'The nextCursor of the previous page, with the same filters and sort.',
    },

    search: {
      type: 'string',
      description: 'A part of the name or the slug of the category, letter case ignored.',
    },
    parentId: { ...parentIdField, description: 'Only the direct children of this category.' },
  },
} as const;

// the picture of a category in three sizes
const categoryImageUrlsSchema = {
  $id: 'categoryImageUrlsSchema',
  type: 'object',
  additionalProperties: false,
  description:
    'The picture of the category, three sizes of it (the whole picture, fit in a square).',
  properties: {
    url200: { type: 'string' },
    url400: { type: 'string' },
    url800: { type: 'string' },
  },
  required: ['url200', 'url400', 'url800'],
} as const;

// the form of the picture of a category
const categoriesImageFormSchema = {
  $id: 'categoriesImageFormSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    image: {
      type: 'string',
      format: 'binary',
      description: 'The picture of the category: a jpeg, png or webp file by its content.',
    },
  },
  required: ['image'],
} as const;

const categoriesCategoryResponseSchema = {
  $id: 'categoriesCategoryResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'number' },
    name: shownTextSchema('The name of the category.'),
    slug: { type: 'string' },
    description: shownTextSchema('The description of the category.'),
    parentId: { type: 'number' },
    imageUrls: { anyOf: [{ $ref: 'categoryImageUrlsSchema#' }, { type: 'null' }] },
    withdrawal: {
      type: ['string', 'null'],
      enum: [...WITHDRAWAL_RULES, null],
      description:
        'The rule of withdrawal the products of the category follow while they have none of ' +
        'their own and no nearer category has one; null follows the category above it.',
    },
    affectedProducts: {
      type: 'integer',
      minimum: 0,
      description:
        'Only in the answer of a change of the rule or of the parent: how many live products took ' +
        'another rule by it (the ones that follow the category, below it too).',
    },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
  required: ['id', 'name', 'imageUrls', 'withdrawal', 'createdAt', 'updatedAt'],
} as const;

export const categoriesListResponseSchema = {
  $id: 'categoriesListResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    items: { type: 'array', items: { $ref: 'categoriesCategoryResponseSchema#' } },
    limit: { type: 'number' },
    nextCursor: {
      anyOf: [{ type: 'string', pattern: '^[A-Za-z0-9_-]+$', minLength: 1 }, { type: 'null' }],
    },
  },
  required: ['items', 'limit'],
} as const;

// a category of the tree with the categories below it, the same shape on every level
const categoryTreeNodeSchema = {
  $id: 'categoryTreeNodeSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'integer' },
    name: {
      type: 'string',
      description: 'The name of the category in the language of the request (else of the shop).',
    },
    slug: { type: 'string' },
    imageUrls: { anyOf: [{ $ref: 'categoryImageUrlsSchema#' }, { type: 'null' }] },
    productCount: {
      type: 'integer',
      minimum: 0,
      description:
        'The products the catalog lists in the category and in every category below it: the ones ' +
        'taken out of the catalog and the ones none of whose variants a buyer sees (a variant ' +
        'is seen when it is for sale and shows a picture) are not counted.',
    },
    children: {
      type: 'array',
      description: 'The categories right below it, by name.',
      items: { $ref: 'categoryTreeNodeSchema#' },
    },
  },
  required: ['id', 'name', 'slug', 'imageUrls', 'productCount', 'children'],
} as const;

const categoryTreeResponseSchema = {
  $id: 'categoryTreeResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      description: 'The categories at the top of the tree, by name.',
      items: { $ref: 'categoryTreeNodeSchema#' },
    },
  },
  required: ['items'],
} as const;

const categoriesCreateBodySchema = {
  $id: 'categoriesCreateBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    name: textsInputSchema({ maxLength: 100, description: 'The name of the category.' }),
    slug: {
      type: 'string',
      maxLength: 100,
      description:
        'The part of the address of the category page, for example phones. The server keeps small ' +
        'latin letters and digits, any other sign becomes a dash, so a slug of other letters only ' +
        'is refused (CATEGORY_SLUG_INVALID). Unique (CATEGORY_SLUG_TAKEN).',
    },
    description: textsInputSchema({
      maxLength: 5000,
      description: 'The description of the category.',
    }),
    parentId: parentIdField,
    withdrawal: withdrawalBodyField,
  },
  required: ['name', 'slug'],
} as const;

const categoriesCreateResponseSchema = {
  $id: 'categoriesCreateResponseSchema',
  allOf: [{ $ref: 'categoriesCategoryResponseSchema#' }],
} as const;

const categoriesUpdateParamsSchema = {
  $id: 'categoriesUpdateParamsSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    categoryId: idPathParam('the category'),
  },
  required: ['categoryId'],
} as const;

const categoriesUpdateBodySchema = {
  $id: 'categoriesUpdateBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    name: textsInputSchema({
      maxLength: 100,
      description: 'The name of the category.',
      patch: true,
    }),
    slug: { type: 'string', maxLength: 100 },
    description: {
      anyOf: [
        textsInputSchema({
          maxLength: 5000,
          description: 'The description of the category; null or an empty text takes it out.',
          patch: true,
        }),
        { type: 'null' },
        { const: '' },
      ],
    },
    parentId: {
      type: ['integer', 'null'],
      minimum: 1,
      maximum: MAX_ID,
      description:
        `The new parent category, a whole number from 1 to ${MAX_ID}; null moves the category to the ` +
        'top. The category moves with its whole branch, never inside its own branch ' +
        '(CATEGORY_PARENT_CYCLE).',
    },
    withdrawal: withdrawalBodyField,
  },
} as const;

const categoriesUpdateResponseSchema = {
  $id: 'categoriesUpdateResponseSchema',
  allOf: [{ $ref: 'categoriesCategoryResponseSchema#' }],
} as const;

const categoriesDeleteParamsSchema = {
  $id: 'categoriesDeleteParamsSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    categoryId: idPathParam('the category'),
  },
  required: ['categoryId'],
} as const;

const categoriesDeleteResponseSchema = {
  $id: 'categoriesDeleteResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    message: { type: 'string' },
    affectedProducts: {
      type: 'integer',
      minimum: 0,
      description:
        'How many live products of the branches below took another rule of withdrawal: the rule ' +
        'of the deleted category is no longer above them.',
    },
  },
  required: ['message', 'affectedProducts'],
} as const;

export const categoriesDtoSchemas = [
  categoriesGetQuerySchema,
  categoryImageUrlsSchema,
  categoriesImageFormSchema,
  categoriesCategoryResponseSchema,
  categoriesListResponseSchema,
  categoryTreeNodeSchema,
  categoryTreeResponseSchema,
  categoriesCreateBodySchema,
  categoriesCreateResponseSchema,
  categoriesUpdateParamsSchema,
  categoriesUpdateBodySchema,
  categoriesUpdateResponseSchema,
  categoriesDeleteParamsSchema,
  categoriesDeleteResponseSchema,
];
