import { shopCountry } from '@config/shopCountries.js';
import { BadRequestError } from '@utils/errors.js';

// What customs need of a product for a parcel that crosses a border: the code of the goods (HS, 6
// to 10 digits; the dots and the spaces of a tariff book are taken out) and the country they were
// made in (two letters, kept in capitals). Both optional on the product: a cart to a country with
// customs is refused while one of its products has none (DELIVERY_CUSTOMS_DATA_MISSING)

const HS_CODE = /^\d{6,10}$/;
const COUNTRY = /^[A-Z]{2}$/;

// the code of a product as an admin writes it; nothing, an empty text and a text of spaces are none
export function normalizeHsCode(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'string') throw new BadRequestError('PRODUCT_HS_CODE_INVALID');

  const code = input.replace(/[\s.]/g, '');
  if (!code) return null;
  if (!HS_CODE.test(code)) throw new BadRequestError('PRODUCT_HS_CODE_INVALID');
  return code;
}

// the country of origin of a product, two letters in any case; none when empty
export function normalizeOriginCountry(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'string') throw new BadRequestError('PRODUCT_ORIGIN_COUNTRY_INVALID');

  const country = input.trim().toUpperCase();
  if (!country) return null;
  if (!COUNTRY.test(country)) throw new BadRequestError('PRODUCT_ORIGIN_COUNTRY_INVALID');
  return country;
}

// a parcel to the country crosses customs: its record says so (docs/taxes.md). A country without a
// record is one the shop does not deliver to, refused before this is asked
export function customsNeededFor(country: string | null): boolean {
  const record = shopCountry(country);
  return record !== null && !record.customsFree;
}

export type CustomsProduct = {
  productId: number;
  name: string;
  hsCode: string | null;
  originCountry: string | null;
  // the weight of a unit: asked only where the declaration is made (a parcel, weights: true); the
  // cart does not ask it, its carrier needs every weight anyway and a manual order has none
  weightGrams?: number | null;
};

// the products of a cart customs cannot take: without the code or the country of origin (or the
// weight of a unit, where it is asked), each once, in the order of the cart
export function productsWithoutCustomsData(
  products: readonly CustomsProduct[],
  opts: { weights?: boolean } = {},
) {
  const seen = new Set<number>();
  return products
    .filter(
      (product) =>
        !product.hsCode ||
        !product.originCountry ||
        (opts.weights === true && product.weightGrams == null),
    )
    .filter((product) => !seen.has(product.productId) && seen.add(product.productId))
    .map((product) => ({ productId: product.productId, name: product.name }));
}
