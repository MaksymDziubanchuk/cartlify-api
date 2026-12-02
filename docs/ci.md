# CI

GitHub Actions checks every push into `develop` and `main` and every pull request into them. Each check is a workflow of its own and runs next to the others: a red one stops none of the rest. The name of every check starts with `CI — `.

## The checks

| Workflow (file)                             | Job                    | What turns it red                                                                                                                                                                                                                                                                                                                                                                                                                     | Runs on                                                                          |
| ------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `CI — Code` (`ci-code.yml`)                 | Code                   | a type error (`npm run typecheck`), lint, the build, an alias import the build left in `dist`                                                                                                                                                                                                                                                                                                                                         | push and pull request, `develop` and `main`                                      |
| `CI — Tests` (`ci-tests.yml`)               | Test groups, Tests 1–3 | a failing test; a test file in no group or in more than one                                                                                                                                                                                                                                                                                                                                                                           | push and pull request, `develop` and `main`                                      |
| `CI — Audit` (`ci-audit.yml`)               | Audit                  | a known vulnerability of high level or above in a package the server runs with (`npm audit --omit=dev --audit-level=high`)                                                                                                                                                                                                                                                                                                            | push and pull request, `develop` and `main`; every day on `main`; by hand        |
| `CI — Secrets` (`ci-secrets.yml`)           | Secrets                | a key, a password or a token anywhere in the git history of the commit (Gitleaks)                                                                                                                                                                                                                                                                                                                                                     | push and pull request, `develop` and `main`                                      |
| `CI — Workflows` (`ci-workflows.yml`)       | Workflows              | a fault of the workflows themselves or of `dependabot.yml` (zizmor)                                                                                                                                                                                                                                                                                                                                                                   | push and pull request, `develop` and `main`                                      |
| `CI — Dependencies` (`ci-dependencies.yml`) | Dependencies           | a package the pull request adds or updates has a license outside the permissive list (MIT, ISC, Apache-2.0, BSD, 0BSD, BlueOak-1.0.0, Unlicense, CC0-1.0, OFL-1.1, CC-BY-4.0) or a known vulnerability of high level or above, in the server and the development tools alike (the dependency review of GitHub); the one exception is the package `elkjs` (EPL-2.0), which comes with the Prisma CLI and is never imported by the code | pull request, `develop` and `main`                                               |
| `CI — DAST` (`ci-dast.yml`)                 | DAST                   | a new kind of finding of the passive scan of the running server (OWASP ZAP, below)                                                                                                                                                                                                                                                                                                                                                    | push and pull request, `develop` and `main`; by hand                             |
| `CI — Database` (`ci-database.yml`)         | Database               | the database is behind the code: its structure differs from `db/tools/structure_snapshot.txt` or a Prisma migration is not applied                                                                                                                                                                                                                                                                                                    | push into `develop` (dev), pull request into `main` (prod); by hand, dev or prod |

The workflows that run only by hand are no checks: `CI — Tests (manual)` (`ci-tests-manual.yml`, below), and the ones that change a database: `DB — run SQL script (manual)` (`db-run-sql.yml`, the scripts `03`–`06` on dev or prod) and `PROD DB — Prisma migrate deploy (develop only)` (`prod-db-migrate.yml`). The order of a change of the database is in [commands](commands.md).

## Tests in groups

The tests run in three groups at once, each on its own runner with its own Docker test database (`npm test` builds it there), every service from its mock and no secret in reach. A group is a list of parts of the launcher (`unit`, `api:<module>`, every other folder of `tests/integration`) in [`.github/test-groups.json`](../.github/test-groups.json), balanced by the time their files take.

- The job **Test groups** (`node .github/scripts/test-groups.mjs check`) lists the files Jest runs and fails when one is in no group or in more than one: a new folder of tests is in none until it is added to a group.
- Each group uploads the coverage of its own files as the artifact `coverage-<group>`; the coverage of the whole suite is the one of a run of every part (locally `npm test -- all`, or by hand below with all the parts).
- The parts of a group: `node .github/scripts/test-groups.mjs parts <group>`.

## The passive scan (DAST)

`CI — DAST` builds the server of the commit and starts it on the runner, on the Docker test database (`npm run db:test:up`) with the synthetic settings of the tests ([`.github/scripts/dast-app.mjs`](../.github/scripts/dast-app.mjs)): no secret, no key of an account of a service. OWASP ZAP (`zap-baseline.py`, the image pinned by its digest) takes the routes from the OpenAPI document ([`.zap/hooks.py`](../.zap/hooks.py), one request to each, without a login), spiders the Swagger page and only reads the answers: no attack and no active scan. Dev and prod are never scanned: some GET routes write to the database, and dev has the real services and the alerts.

- The rules are in [`.zap/rules.tsv`](../.zap/rules.tsv): a rule marked `FAIL` that matches turns the check red, a `WARN` stays a warning. The findings known before are warnings, each with what it is; any other rule fails.
- The report is the artifact `zap-report` (`report.html`, `report.json` and the log of the server).
- The check is not required: a new finding is read and decided, not merged around. The full scan with a login and the active rules belongs to the security check, on a stand of its own.
- A run takes about 5 minutes.

## Real services by hand

Actions → `CI — Tests (manual)` (`ci-tests-manual.yml`) → Run workflow, with `parts`: the parts and the services, as for `npm test` ([commands](commands.md)), for example `api:payments api:orders api:returns service:stripe`. Such a run takes the parts in one job, with the secrets of the test accounts of the services it names (`STRIPE_TEST_SECRET_KEY`, `SENDGRID_API_TEST_KEY` and `EMAIL_FROM`, `CLOUDINARY_URL`, `OPENAI_API_TEST_KEY`, `FISKALY_API_TEST_KEY` and `FISKALY_API_TEST_SECRET`); a real service without its secret stops the run. An empty `parts` runs every part with the mocks. GitHub starts a manual run only of a workflow whose file is on `main` (the default branch); the run takes the file of the branch it is given. From the command line:

```bash
gh workflow run ci-tests-manual.yml --ref <branch> -f parts="api:payments service:stripe"
```

## Safety of the CI itself

- Every action is pinned by the full commit of its release, with the version in a comment next to it; Dependabot (`github-actions`) moves both. The images of Gitleaks, zizmor and ZAP are pinned by their digest.
- Every workflow starts with no rights (`permissions: {}`), every job takes only `contents: read`; every job has a `timeout-minutes`; the checkout keeps no credential (`persist-credentials: false`).
- The repository and its logs are public. Gitleaks runs with `--redact` and prints no part of what it found, only the file, the commit, the line and the kind. The workflows that reach a database mask every part of its address before anything connects (`.github/scripts/mask-db-urls.sh`). An input of a manual run reaches a script as a variable, never pasted into its text.
- Findings of Gitleaks that are no secrets are in `.gitleaksignore` by their fingerprint (`commit:file:rule:line`, no value). A real secret is not ignored: it is revoked at its service and a new one is set.
- zizmor runs offline, it asks nothing of the network.

## Dependabot

`.github/dependabot.yml`: a weekly pull request into `develop` for npm (the small updates together, every major one apart) and for the actions; an update waits 7 days after its release (`cooldown`). The alerts of Dependabot are on; its pull requests of security updates are off, since they go into `main`, past `develop`: the fix of an alert comes with the weekly updates, and the daily `CI — Audit` is red meanwhile when the vulnerability is high. A vulnerable package that a tool pulls in, and that the tool has not updated yet, is lifted by `overrides` in `package.json` (`glob` and `minimatch` of Jest and of `eslint-plugin-import-x`, 02.12.2026); an override goes away once the tools take the fixed version themselves.

## On GitHub and Railway

- `main` takes changes only through a pull request whose required checks are green (no review is required): Code, Test groups, Tests 1, Tests 2, Tests 3, Audit, Secrets, Workflows, Dependencies, Database; force-push and deletion are refused on `main` and `develop`; a push straight into `develop` stays allowed.
- The secrets of GitHub: the test keys of the services above, and the addresses of the databases for `CI — Database` and the manual workflows (`DEV_DB_URL`, `PROD_DB_URL`, `PROD_MIGRATION_DATABASE_URL`).
- Secret scanning and push protection of GitHub are on as well; Gitleaks does not depend on them.
- Railway deploys a commit of `develop` (dev) or `main` (prod) only when its checks are green (Wait for CI). While a change of the database still needs the app stopped, the app stays down until the CI of the commit is green.
