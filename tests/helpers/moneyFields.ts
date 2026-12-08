// The fields of money of the swagger document (GET /documentation/json), for the guard of the right
// of the money (tests/integration/api/system/moneyFields.test.ts) and its test of the behaviour
// (tests/integration/api/admin/financeAccess.test.ts)

type Schema = Record<string, unknown>;
type Content = { schema?: Schema };

export type MoneyOperation = {
  'x-money-guard'?: 'all' | string[];
  'x-roles'?: string[];
  // a list over several orders or statements: the sums a buyer sees in one card are money of the
  // shop in it
  'x-money-list'?: boolean;
  parameters?: { in: string; name: string; schema?: Schema }[];
  requestBody?: { content?: Record<string, Content> };
  responses?: Record<string, { content?: Record<string, Content> }>;
};

export type MoneyDocument = {
  paths: Record<string, Record<string, MoneyOperation>>;
  components: { schemas?: Record<string, Schema> };
};

export type MoneyField = {
  operation: string;
  method: string;
  url: string;
  where: 'request' | 'query' | 'response';
  // the path of the field: items[].cost
  path: string;
  // the name of the field itself: cost
  name: string;
  kind: string | undefined;
  // the field sits in a multipart form, which its controller checks
  form: boolean;
  // the status of the answer that holds it
  status?: string | undefined;
  // the field may be null and says so for an admin without the right, or a list or an object above
  // it says it is empty or null then
  saysHidden: boolean;
};

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

// a number with the name of money: a word of its name (camel case) is a sum, a rate, a tax, a price;
// a count named so carries none, an id is no money, but the tax group of a product, which sets
// its tax
const MONEY_WORD =
  /^(prices?|sales?|costs?|amounts?|totals?|subtotals?|fees?|tax(es)?|vat|rates?|paid|values?|revenues?|refund(s|ed)?|deduct(ed|ion)?|margins?|discounts?|net|gross|balances?|withdrawn|income|sums?|owed|money|compensations?|spent|charges?|flat)$/;

export const isMoneyName = (name: string): boolean =>
  name === 'taxGroupId' ||
  (!/Ids?$/.test(name) &&
    name.split(/(?=[A-Z])|_/).some((word) => MONEY_WORD.test(word.toLowerCase())));

// the routes with a multipart form whose controller checks the money among its parts itself
// (a form is no body to the guards of the routes)
export const MONEY_FORM_ROUTES: readonly string[] = [
  'POST /api/products',
  'PATCH /api/products/{productId}',
];

// the words with which a description says the field is null, or a list empty, for an admin without
// the right of the money
export const HIDDEN_WORDS = /without the right of the money/i;

export const operationsOf = (doc: MoneyDocument) =>
  Object.entries(doc.paths).flatMap(([url, item]) =>
    Object.entries(item)
      .filter(([method]) => METHODS.includes(method))
      .map(([method, operation]) => ({
        name: `${method.toUpperCase()} ${url}`,
        method: method.toUpperCase(),
        url,
        operation,
      })),
  );

// a route an admin gets to: one without a guard of roles, or one whose guard lets ADMIN in
export const reachesAdmin = (operation: MoneyOperation): boolean =>
  !operation['x-roles'] || operation['x-roles'].includes('ADMIN');

// money of the shop in the answer of the operation: a field of the shop, or, in a list over several
// orders or statements, a sum a buyer sees in one card (the prices of the variants aside)
export const isShopMoneyIn = (field: MoneyField, operation: MoneyOperation): boolean =>
  field.kind === 'shop' ||
  (operation['x-money-list'] === true &&
    field.kind === 'buyer' &&
    !/(^|.)variant./.test(field.path));

const typesOf = (schema: Schema): string[] => [schema.type ?? []].flat() as string[];

// a null the field may be: a list of types, or nullable of the document (openapi 3.0)
const isNullable = (schema: Schema) =>
  typesOf(schema).includes('null') ||
  schema.nullable === true ||
  ((schema.anyOf ?? []) as Schema[]).some((one) => one.type === 'null');

const isNumber = (schema: Schema) =>
  typesOf(schema).some((type) => type === 'number' || type === 'integer');

export function moneyFieldsOf(doc: MoneyDocument): MoneyField[] {
  const out: MoneyField[] = [];
  const resolve = (node: Schema): Schema => {
    const ref = node.$ref;
    if (typeof ref !== 'string') return node;
    const name = ref.replace(/^#\/components\/schemas\//, '');
    return { ...(doc.components.schemas?.[name] ?? {}), ...node, $ref: undefined, refName: name };
  };

  for (const { name: operation, method, url, operation: op } of operationsOf(doc)) {
    const base = { operation, method, url };
    const walk = (
      raw: unknown,
      path: string,
      fieldName: string,
      where: MoneyField['where'],
      form: boolean,
      said: boolean,
      seen: string[],
      status?: string,
    ) => {
      if (!raw || typeof raw !== 'object') return;
      const node = resolve(raw as Schema);
      const refName = node.refName as string | undefined;
      if (refName && seen.includes(refName)) return;
      const nextSeen = refName ? [...seen, refName] : seen;
      const description = typeof node.description === 'string' ? node.description : '';
      const saysHere = HIDDEN_WORDS.test(description);

      if (fieldName && isNumber(node) && isMoneyName(fieldName)) {
        out.push({
          ...base,
          where,
          path,
          name: fieldName,
          kind: node['x-money'] as string | undefined,
          form,
          status,
          saysHidden: said || (saysHere && isNullable(node)),
        });
      } else if (fieldName && node['x-money'] !== undefined && isNumber(node)) {
        out.push({
          ...base,
          where,
          path,
          name: fieldName,
          kind: node['x-money'] as string,
          form,
          status,
          saysHidden: said || (saysHere && isNullable(node)),
        });
      }

      // a list or an object that says it is empty or null without the right covers what it holds
      const holds = said || (saysHere && !isNumber(node));
      for (const [key, child] of Object.entries(
        (node.properties ?? {}) as Record<string, unknown>,
      )) {
        walk(child, path ? `${path}.${key}` : key, key, where, form, holds, nextSeen, status);
      }
      if (node.items)
        walk(node.items, `${path}[]`, fieldName, where, form, holds, nextSeen, status);
      if (node.additionalProperties && typeof node.additionalProperties === 'object') {
        walk(
          node.additionalProperties,
          `${path}.*`,
          fieldName,
          where,
          form,
          holds,
          nextSeen,
          status,
        );
      }
      for (const key of ['allOf', 'anyOf', 'oneOf']) {
        for (const child of (node[key] ?? []) as unknown[]) {
          walk(child, path, fieldName, where, form, holds, nextSeen, status);
        }
      }
    };

    for (const parameter of op.parameters ?? []) {
      if (parameter.in === 'query' && parameter.schema) {
        walk(parameter.schema, parameter.name, parameter.name, 'query', false, false, []);
      }
    }
    for (const [type, content] of Object.entries(op.requestBody?.content ?? {})) {
      walk(content.schema, '', '', 'request', type.startsWith('multipart/'), false, []);
    }
    for (const [status, response] of Object.entries(op.responses ?? {})) {
      if (!status.startsWith('2')) continue;
      for (const content of Object.values(response.content ?? {})) {
        walk(content.schema, '', '', 'response', false, false, [], status);
      }
    }
  }

  return out;
}

// A fake id of a row no test has: a write with it stops at its guard or finds nothing to change
export const FAKE_ID = 2_147_483_000;

const PATTERN_TRIES = ['ES', 'A1', 'a', '1', 'abc', 'ES-1', 'https://example.com/a'];

// The least body the schema of a request takes, with the field at `path` (items[].cost) set to a
// sum that counts (1): required fields only, the first shape of a choice that holds the path, a
// fake id for every id
export function sampleOf(doc: MoneyDocument, raw: unknown, path: string[], name = ''): unknown {
  const resolve = (node: Schema): Schema => {
    const ref = node.$ref;
    if (typeof ref !== 'string') return node;
    return { ...(doc.components.schemas?.[ref.replace(/^#\/components\/schemas\//, '')] ?? {}) };
  };
  const node = resolve((raw ?? {}) as Schema);
  const choices = ((node.anyOf ?? node.oneOf) as Schema[] | undefined)?.map(resolve);
  if (choices) {
    const holds = (one: Schema): boolean =>
      path.length === 0 || JSON.stringify(one).includes(`"${path[0]!.replace('[]', '')}"`);
    const pick =
      choices.find((one) => one.type !== 'null' && holds(one)) ??
      choices.find((one) => one.type !== 'null')!;
    // a choice adds to the schema it sits in: its required fields to the ones there
    return sampleOf(
      doc,
      {
        ...node,
        anyOf: undefined,
        oneOf: undefined,
        ...pick,
        properties: { ...(node.properties as object), ...(pick.properties as object) },
        required: [...((node.required as string[]) ?? []), ...((pick.required as string[]) ?? [])],
      },
      path,
      name,
    );
  }
  if (node.allOf) {
    const merged = (node.allOf as Schema[]).map(resolve).reduce(
      (all, one) => ({
        ...all,
        ...one,
        properties: { ...(all.properties as object), ...(one.properties as object) },
        required: [...((all.required as string[]) ?? []), ...((one.required as string[]) ?? [])],
      }),
      { ...node, allOf: undefined } as Schema,
    );
    return sampleOf(doc, merged, path, name);
  }
  const types = typesOf(node).filter((type) => type !== 'null');
  const type = types[0] ?? (node.properties ? 'object' : node.items ? 'array' : 'string');
  if (node.enum) return (node.enum as unknown[]).find((value) => value !== null);
  if (node.const !== undefined) return node.const;

  if (type === 'object') {
    const props = (node.properties ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const [head, ...rest] = path;
    const key = head?.replace('[]', '');
    const wanted = [...((node.required as string[]) ?? [])];
    if (key && !wanted.includes(key)) wanted.push(key);
    if (wanted.length === 0 && typeof node.minProperties === 'number' && node.minProperties > 0) {
      wanted.push(Object.keys(props)[0]!);
    }
    for (const prop of wanted) {
      if (props[prop]) out[prop] = sampleOf(doc, props[prop], prop === key ? rest : [], prop);
      else if (prop === key && node.additionalProperties) {
        out.ES = sampleOf(doc, node.additionalProperties, rest, name);
      }
    }
    if (key === '*' && node.additionalProperties) {
      out.ES = sampleOf(doc, node.additionalProperties, rest, name);
    }
    return out;
  }
  if (type === 'array') {
    const count = Math.max(1, (node.minItems as number) ?? 0);
    const [head, ...rest] = path;
    const inside = head?.endsWith('[]') ? [head.slice(0, -2), ...rest].filter(Boolean) : path;
    return Array.from({ length: count }, (_, at) => {
      const item = sampleOf(doc, node.items, inside, name);
      return typeof item === 'number' && /Ids?$/.test(name) ? item - at : item;
    });
  }
  if (type === 'number' || type === 'integer') {
    if (/Ids?$|^id$/.test(name)) return Math.min(FAKE_ID, (node.maximum as number) ?? FAKE_ID);
    const low = (node.minimum as number) ?? ((node.exclusiveMinimum as number) ?? 0) + 1;
    const value = Math.max(1, low);
    return typeof node.maximum === 'number' ? Math.min(value, node.maximum) : value;
  }
  if (type === 'boolean') return true;
  // a string
  if (node.format === 'date-time') return new Date(Date.now() + 86_400_000).toISOString();
  if (node.format === 'date') return new Date().toISOString().slice(0, 10);
  if (node.format === 'email') return 'nobody@example.com';
  if (node.format === 'uri') return 'https://example.com/a';
  if (typeof node.pattern === 'string') {
    const pattern = new RegExp(node.pattern);
    const fit = PATTERN_TRIES.find((one) => pattern.test(one));
    if (fit) return fit;
  }
  const length = Math.max(1, (node.minLength as number) ?? 0);
  return 'a'.repeat(Math.min(length, 20)).padEnd(length, 'a');
}
