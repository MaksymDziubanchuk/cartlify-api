import { idPathParam } from '@schemas/idPathParam.js';

export const productIdParamSchema = {
  $id: 'productIdParamSchema',
  type: 'object',
  properties: {
    productId: idPathParam('the product'),
  },
  required: ['productId'],
  additionalProperties: false,
} as const;

export const paramsSchemas = [productIdParamSchema];
