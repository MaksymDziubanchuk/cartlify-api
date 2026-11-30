import { asTexts, requestText, textIn } from '@helpers/texts.js';

// the name an order item goes by in a mail, an export and a payment page: the copy of the name of
// its variant that the confirmation kept (order_items."productName", db/05), of several languages,
// in the language given (a mail, a document) or of the request being answered. A row from before the
// copies has none and goes by the name of its product
export const itemNameOf = (
  item: {
    productName: unknown;
    variantId: number;
    product: { name: string };
  },
  locale?: string,
): string =>
  (locale === undefined
    ? requestText(item.productName)
    : textIn(asTexts(item.productName), locale)) ?? item.product.name;
