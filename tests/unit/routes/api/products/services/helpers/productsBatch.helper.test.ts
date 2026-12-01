import { describe, expect, it } from '@jest/globals';

import {
  refuseTogether,
  repeatedIds,
} from '@routes/api/products/services/helpers/productsBatch.helper.js';
import { BadRequestError, ConflictError, NotFoundError } from '@utils/errors.js';

import { rejectedBy } from '../../../../../../helpers/errors.js';

// a change of many products is all or nothing: a refusal names every product refused the same way
// (details.products), the first product refused names the code

type Item = { productId: number; refuse?: Error };

const check = (item: Item) => {
  if (item.refuse) throw item.refuse;
  return item.productId * 10;
};

const run = (items: Item[]) => refuseTogether(items, (item) => item.productId, check);

describe('refuseTogether', () => {
  it('gives the result of each item in its order when none is refused', async () => {
    await expect(run([{ productId: 3 }, { productId: 1 }])).resolves.toEqual([30, 10]);
  });

  it('waits for a check that answers later', async () => {
    const items = [{ productId: 2 }, { productId: 5 }];

    await expect(
      refuseTogether(
        items,
        (item) => item.productId,
        async (item) => item.productId + 1,
      ),
    ).resolves.toEqual([3, 6]);
  });

  it('names every product refused with the code of the first one, with the details of each', async () => {
    const err = await rejectedBy(() =>
      run([
        { productId: 1 },
        {
          productId: 2,
          refuse: new ConflictError('PRODUCT_SALE_DECISION_REQUIRED', { salePrice: 5 }),
        },
        { productId: 3, refuse: new NotFoundError('CATEGORY_NOT_FOUND') },
        {
          productId: 4,
          refuse: new ConflictError('PRODUCT_SALE_DECISION_REQUIRED', { salePrice: 7 }),
        },
      ]),
    );

    expect(err).toMatchObject({
      statusCode: 409,
      errorCode: 'PRODUCT_SALE_DECISION_REQUIRED',
      details: {
        products: [
          { productId: 2, salePrice: 5 },
          { productId: 4, salePrice: 7 },
        ],
      },
    });
  });

  it('lets an error that is no refusal through as it is', async () => {
    const broken = new Error('connection lost');

    const err = await rejectedBy(() =>
      run([
        { productId: 1, refuse: new BadRequestError('PRODUCT_NAME_INVALID') },
        { productId: 2, refuse: broken },
      ]),
    );

    expect(err).toBe(broken);
  });
});

describe('repeatedIds', () => {
  it('names each id given more than once, once, in the order they come back', () => {
    expect(repeatedIds([4, 2, 4, 9, 2, 4])).toEqual([4, 2]);
  });

  it('is empty when each id comes once', () => {
    expect(repeatedIds([1, 2, 3])).toEqual([]);
  });
});
