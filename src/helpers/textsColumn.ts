export type Texts = Record<string, string>;

// a column of texts as Prisma reads it (db/06 keeps its shape, cartlify.texts_valid). Apart from
// texts.ts, which reads the settings of the shop: the settings load with it
export const asTexts = (value: unknown): Texts | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Texts) : null;
