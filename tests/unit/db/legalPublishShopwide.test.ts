import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from '@jest/globals';

// A version of the terms or of the contract (legal_documents) takes the lock of its kind, and every
// confirmation of an order waits for that lock (it keeps the version in force). A test that
// publishes one, even in a transaction it rolls back, makes the confirmations of the files that run
// next to it wait and fail now and then with 409: such a test is a test of the whole shop
// (*.shopwide.test.ts, run alone). This reads the integration tests and their helpers and fails on
// a file that is not shopwide and publishes the terms or a contract, itself or through a helper.
// A version of the privacy policy takes no lock an order waits for, and is free

const TESTS = path.join(process.cwd(), 'tests');
const INTEGRATION = path.join(TESTS, 'integration');

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(path.join(dir, entry.name)) : [path.join(dir, entry.name)],
  );

const isTest = (file: string) => file.endsWith('.test.ts');
const isShopwide = (file: string) => file.endsWith('.shopwide.test.ts');

// an insert of a row of legal_documents; the statement runs to the end of its template literal
const INSERT = /insert\s+into\s+(?:cartlify\.)?"?legal_documents"?/gi;

// whether the code inserts a version of the terms or of the contract: an insert whose kind is not
// the privacy policy written out (a kind given as a parameter counts, it may be either)
function insertsTermsOrContract(code: string): boolean {
  for (const match of code.matchAll(INSERT)) {
    const start = match.index;
    const end = code.indexOf('`', start);
    const statement = code.slice(start, end === -1 ? undefined : end);
    const privacyOnly =
      /'privacy'/.test(statement) && !/'terms'/.test(statement) && !/'contract'/.test(statement);
    if (!privacyOnly) return true;
  }
  return false;
}

// the top-level declarations of a file of helpers, each with its code: a function, a const, a
// class (a declaration starts at the start of a line)
const DECLARATION =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+|class\s+)(\w+)/gm;

function declarationsOf(code: string): { name: string; body: string }[] {
  const starts = [...code.matchAll(DECLARATION)].map((match) => ({
    name: match[1]!,
    index: match.index,
  }));
  return starts.map((start, i) => ({
    name: start.name,
    body: code.slice(start.index, starts[i + 1]?.index ?? code.length),
  }));
}

const calls = (code: string, name: string) => new RegExp(`\\b${name}\\s*[(<]`).test(code);

// the helpers (every file of tests/ that is not a test) that publish the terms or a contract, by
// name: those that insert one, then those that call one of them, until no new one is found
function publishingHelpers(helperSources: readonly string[]): Set<string> {
  const declarations = helperSources.flatMap(declarationsOf);
  const found = new Set(
    declarations.filter((d) => insertsTermsOrContract(d.body)).map((d) => d.name),
  );
  for (let grew = true; grew;) {
    grew = false;
    for (const d of declarations) {
      if (found.has(d.name)) continue;
      if ([...found].some((name) => calls(d.body, name))) {
        found.add(d.name);
        grew = true;
      }
    }
  }
  return found;
}

// what in a test file publishes the terms or a contract: its own insert, or a call of such a helper
function publishersIn(code: string, helpers: ReadonlySet<string>): string[] {
  const own = insertsTermsOrContract(code) ? ['insert into legal_documents'] : [];
  return [...own, ...[...helpers].filter((name) => calls(code, name))];
}

const read = (file: string) => readFileSync(file, 'utf8');
const relative = (file: string) => path.relative(TESTS, file).split(path.sep).join('/');

const helperFiles = filesUnder(TESTS).filter(
  (file) =>
    file.endsWith('.ts') &&
    !isTest(file) &&
    !relative(file).startsWith('coverage/') &&
    !relative(file).startsWith('unit/'),
);
const helpers = publishingHelpers(helperFiles.map(read));
const integrationTests = filesUnder(INTEGRATION).filter(isTest);

describe('the tests that publish the terms or a contract', () => {
  it('finds an insert of the terms, of a contract or of a kind given as a parameter', () => {
    const terms = "await db.rows(`insert into cartlify.legal_documents (kind) values ('terms')`);";
    const contract =
      'await db.rows(`INSERT INTO legal_documents (kind) values (\'contract\'::cartlify."LegalDocumentKind")`);';
    const parameter =
      'await db.rows(`insert into cartlify.legal_documents (kind) values ($1::cartlify."LegalDocumentKind")`, kind);';
    const privacy =
      "await db.rows(`insert into cartlify.legal_documents (kind) values ('privacy')`);";
    const select = "await db.rows(`select * from cartlify.legal_documents where kind = 'terms'`);";

    expect([terms, contract, parameter].map(insertsTermsOrContract)).toEqual([true, true, true]);
    expect([privacy, select].map(insertsTermsOrContract)).toEqual([false, false]);
  });

  it('finds a helper that publishes, and a helper that calls it', () => {
    const helperSource = [
      'export async function publishTerms(db) {',
      "  await db.rows(`insert into cartlify.legal_documents (kind) values ('terms')`);",
      '}',
      '',
      'export async function shopWithTerms(db) {',
      '  await publishTerms(db);',
      '}',
      '',
      'export async function publishPolicy(db) {',
      "  await db.rows(`insert into cartlify.legal_documents (kind) values ('privacy')`);",
      '}',
      '',
    ].join('\n');

    const found = publishingHelpers([helperSource]);

    expect([...found].sort()).toEqual(['publishTerms', 'shopWithTerms']);
    expect(publishersIn('await shopWithTerms(db);', found)).toEqual(['shopWithTerms']);
    expect(publishersIn('await publishPolicy(db);', found)).toEqual([]);
  });

  it('knows the helpers of the tests that publish a contract', () => {
    expect(helpers).toContain('publishContractIn');
  });

  it('sees the shopwide files that publish them, so the check reads the right files', () => {
    const shopwide = integrationTests
      .filter(isShopwide)
      .filter((file) => publishersIn(read(file), helpers).length > 0)
      .map(relative);

    expect(shopwide).toEqual(
      expect.arrayContaining([
        'integration/db/legal.shopwide.test.ts',
        'integration/db/returnMoney.shopwide.test.ts',
      ]),
    );
  });

  it('has no file that is not shopwide and publishes the terms or a contract', () => {
    const offenders = integrationTests
      .filter((file) => !isShopwide(file))
      .map((file) => ({ file: relative(file), by: publishersIn(read(file), helpers) }))
      .filter((entry) => entry.by.length > 0);

    expect(offenders).toEqual([]);
  });
});
