// the groups of test parts the tests workflow runs at once (.github/test-groups.json), each group on
// its own runner with its own test database. The parts are the ones of the launcher (tests/run.mjs):
// unit, api:<folder of tests/integration/api>, <any other folder of tests/integration>.
//
//   node .github/scripts/test-groups.mjs check      every file jest runs is in exactly one group;
//                                                   a new folder of tests is in none until it is added
//   node .github/scripts/test-groups.mjs parts <g>   the parts of group g, for npm test -- <parts>

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const groups = JSON.parse(readFileSync(path.join(rootDir, '.github', 'test-groups.json'), 'utf8'));

// the folder of a part, from the root with forward slashes and a trailing one, as tests/run.mjs
// names them (discoverParts)
function dirOf(part) {
  if (part === 'unit') return 'tests/unit/';
  if (part.startsWith('api:')) return `tests/integration/api/${part.slice('api:'.length)}/`;
  return `tests/integration/${part}/`;
}

// the test files jest runs, every project, from the root with forward slashes
function jestFiles() {
  const result = spawnSync(
    process.execPath,
    [path.join('node_modules', 'jest', 'bin', 'jest.js'), '--listTests', '--json'],
    // no file is left out here: the files of a skipped service are still in a group
    { cwd: rootDir, encoding: 'utf8', env: { ...process.env, TEST_SKIP_FILES: '' } },
  );

  if (result.status !== 0) {
    console.error(result.stdout, result.stderr);
    throw new Error('jest did not list the test files');
  }

  return JSON.parse(result.stdout).map((file) =>
    path.relative(rootDir, file).split(path.sep).join('/'),
  );
}

function check() {
  const problems = [];
  const owners = new Map();

  for (const [group, parts] of Object.entries(groups)) {
    for (const part of parts) {
      if (part === 'api' || !existsSync(path.join(rootDir, dirOf(part)))) {
        problems.push(`group ${group}: ${part} is no part of the tests (no folder ${dirOf(part)})`);
      }
      owners.set(part, [...(owners.get(part) ?? []), group]);
    }
  }

  for (const [part, of] of owners) {
    if (of.length > 1) problems.push(`${part} is in more than one group: ${of.join(', ')}`);
  }

  const files = jestFiles();
  const unowned = new Map();

  for (const file of files) {
    const parts = [...owners.keys()].filter((part) => file.startsWith(dirOf(part)));
    if (parts.length === 0) {
      // reported by folder: a new part brings its files together
      const folder = file.split('/').slice(0, -1).join('/');
      unowned.set(folder, (unowned.get(folder) ?? 0) + 1);
    }
  }

  for (const [folder, count] of unowned) {
    problems.push(`${count} test file(s) in ${folder} are in no group of .github/test-groups.json`);
  }

  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }

  const sizes = Object.entries(groups).map(([group, parts]) => {
    const own = files.filter((file) => parts.some((part) => file.startsWith(dirOf(part))));
    return `group ${group}: ${parts.length} parts, ${own.length} files`;
  });
  console.log(`${files.length} test files, each in exactly one group\n${sizes.join('\n')}`);
}

const [command, group] = process.argv.slice(2);

if (command === 'check') {
  check();
} else if (command === 'parts' && groups[group]) {
  console.log(groups[group].join(' '));
} else {
  console.error('usage: test-groups.mjs check | parts <group>');
  process.exit(1);
}
