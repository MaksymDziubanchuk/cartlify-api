import { describe, expect, it } from '@jest/globals';

import { newProductChanges } from '@routes/api/products/services/helpers/productCreate.helper.js';

// what the line of the admin log says of a new product: the fields every product has, and of the
// optional ones only those this product has. The other optional fields are checked where a product
// is made with them (tests/integration/api/products: safety, customs, documents, withdrawalRule)

type Args = Parameters<typeof newProductChanges>;

const product = (fields: object): Args[0] =>
  ({
    fields: {
      name: 'Lamp',
      description: null,
      categoryId: 3,
      warnings: null,
      hsCode: null,
      originCountry: null,
      taxGroupId: null,
      taxExceptions: {},
      withdrawal: null,
      ...fields,
    },
    documentIds: [],
  }) as unknown as Args[0];

const parties = { manufacturer: { id: 11 }, euResponsible: null } as unknown as Args[1];

const of = (field: string, value: unknown) => ({ field, old: null, new: value });

describe('newProductChanges', () => {
  it('names no optional field the product does not have', () => {
    expect(newProductChanges(product({}), parties)).toEqual([
      of('name', 'Lamp'),
      of('description', null),
      of('categoryId', 3),
      of('manufacturerId', 11),
    ]);
  });

  it('names the tax group and the classes of the countries the product has', () => {
    const tax = { taxGroupId: 5, taxExceptions: { ES: 'reduced' } };

    expect(newProductChanges(product(tax), parties).slice(4)).toEqual([
      of('taxGroupId', 5),
      of('taxExceptions', { ES: 'reduced' }),
    ]);
  });
});
