# Contributing

Thanks for helping. MiaSDR runs on Next.js 16, which changed APIs and file conventions. Before you write Next.js code, read the guide for the API you touch under `node_modules/next/dist/docs/`. [AGENTS.md](AGENTS.md) says the same for coding agents; `next dev` rewrites that file, so leave it in place.

## Set up

You need Node 22, Docker and pnpm 10 (the version is pinned in `package.json`; `corepack enable` picks it up).

```bash
corepack enable
pnpm install
cp .env.example .env
docker run -d --name miasdr-dev -e POSTGRES_USER=miasdr -e POSTGRES_PASSWORD=CHANGEME -e POSTGRES_DB=miasdr \
  -p 127.0.0.1:5432:5432 postgres:17
```

In `.env`, replace `BETTER_AUTH_SECRET`, `INTEGRATION_CREDENTIALS_KEY` and `UNSUBSCRIBE_SECRET` with values of at least 32 characters (`openssl rand -hex 32` prints one), and uncomment the `DATABASE_URL` and `DATABASE_SSL` lines at the bottom. Then:

```bash
pnpm db:migrate
pnpm dev
```

Open `http://localhost:3000`. The first visit asks you to create the owner account.

## Where code goes

```
src/app/            routes and screens; route handlers stay thin; _lib/api.ts holds the route wrappers, _lib/api-client.ts the browser caller
src/contexts/<ctx>/ one bounded context: ai (every model call), brain (what an organization knows, shown as Brain), people (leads, contacts, companies), outreach, conversations, deals, grid, mia (the agent that fills Brain, checks fit and chats), identity, tenancy, agent-access (MCP tokens, limits, activity), integrations, analytics
  domain/           pure rules with unit tests; imports no framework, database or other layer
  application/      use cases and ports; checks permissions; never imports infrastructure
  infrastructure/   Drizzle stores, read models and adapters (Gmail, Unipile, Anthropic, OpenRouter)
  <subdomain>/      the same three layers for one part of a large context:
                    outreach/email, outreach/linkedin, conversations/ai, conversations/actions, conversations/after-reply, grid/enrichment
src/read-models/    screen reads that join the tables of several contexts
src/composition/    wiring that spans contexts; routes import it, no context does
src/platform/       the database (client, schema barrel, migrations, shared read predicates) and the job scheduler
src/shared/         the kernel: errors, env, time zones, formatting; imports nothing above it
src/architecture/   tests that check the whole repository: layers, boundaries, table ownership, copy, docs
src/components/     ui/ primitives (shadcn, with cn in ui/utils.ts), hooks/ and shell/ app-wide components
```

A screen's own pieces sit next to its `page.tsx`. Once a route folder holds more than a handful of them, components go in `_components/` and pure logic with its tests in `_lib/`, as `tables`, `campaigns/[id]`, `inbox/[id]` and `leads` do. UI that several areas share lives in `src/app/(app)/_components` (the person views, the record header); primitives and the app shell live in `src/components`.

New infrastructure files take one of these names: `drizzle-<noun>-store.ts` for a store that implements a port, `<noun>-read-model.ts` or `<noun>-read.ts` for a read across tables, `<noun>-sql.ts` for SQL helpers that run inside another write's transaction, and `composition.ts` or `<module>-composition.ts` for wiring. An outside vendor's adapter sits in `infrastructure/vendors/`, with no `-composition` file inside. Some older files predate the rule.

Unit tests of `domain/` and `application/` sit next to the file they test. Tests of `infrastructure/` and `src/platform/db`, most of them integration tests against Postgres, sit in that folder's `__tests__/`.

The tiers under `src/` import downward only: `shared`, then `platform`, then the contexts, then `read-models`, then `composition`, then `app`. [The feature map](docs/feature-map.md) says which pages, use cases and browser specs belong to a feature.

A route handler calls `withActor` or `withAdmin`, then one use case. These checks keep the layers apart:

- ESLint (`eslint.config.mjs`) stops `domain/` from importing `application/`, `infrastructure/`, `src/platform`, Next.js, React or Drizzle. It also keeps the clock, random values and `process.env` out of `domain/`, queries out of `src/app` and `src/components`, and the UI out of everything below it. It stops `application/` from importing `infrastructure/` and runtime `src/platform` code: a use case takes the database and job slots through ports, and may import platform types and the driver-free `@/platform/db/errors`.
- `src/architecture/context-dependencies.test.ts` keeps contexts in layers (identity, tenancy, agent-access, integrations, ai, brain, people, outreach, conversations, then deals, grid and analytics, then mia): a context imports only lower layers and never `src/composition`. When a lower context needs a higher one, declare a port in the lower context and wire it in `src/composition`.
- `src/architecture/context-dependencies.test.ts` also keeps `src/shared` free of every tier above it, lets `src/platform` import a context only where its shrink-only list allows, and keeps Drizzle, the driver and the schema barrel out of `src/composition`: a query there belongs in the context that owns the table.
- `src/architecture/context-dependencies.test.ts` also fixes what a context publishes to the contexts above it: `domain/`, `application/`, schema and composition files, plus the few infrastructure modules in `PUBLISHED_INFRASTRUCTURE`. Wiring that spans contexts lives in `src/composition` (`deals.ts`, `person-lifecycle.ts`, `inbox-filing.ts`).
- `src/architecture/app-boundaries.test.ts` lets `src/app` and `src/components` import a context's `infrastructure/` only through its composition files (`composition.ts`, `*-composition.ts`) and identity's session and auth modules. Add a wired deps function to the composition file instead of importing a store.
- `src/architecture/table-ownership.test.ts` lets only the context that declares a table write it, and lets a context read a higher layer's tables only through that context's read model. It reads imported tables and the table names after `from` and `join` in raw `sql` templates, and scans `src/platform` too.
- `src/architecture/lint-rules.test.ts` puts one violation of each ESLint restriction in each part of the tree and expects lint to report it. A new restriction gets a case there.
- `src/architecture/copied-functions.test.ts` finds a function that stands in two files. Move it to the lowest layer that both may import. `eslint.local-rules.mjs` holds the two lint rules that compute something: a day in milliseconds, and a noun picked by hand for a number.
- `src/architecture/doc-comments.test.ts` finds a doc comment that lost its code, and `docs-names.test.ts` a quoted section of `docs/decisions.md` that does not exist.
- `src/architecture/released-migrations.test.ts` holds each released migration to its hash. A change goes in a new migration.
- `src/architecture/claim-fences.test.ts` checks that every write that ends a queue claim checks the claim's token (`heldBy` or `heldSince`), in every table that declares a `claim_token`.
- `src/architecture/module-state.test.ts` refuses a lock, a cache or a registry at the top of a module without a reason: another process does not see it.
- `src/architecture/status-guards.test.ts` checks that every write of a status with a transition table (drafts, sends, enrollments, campaigns, follow-up runs and the others in `GUARDED`) names the statuses it moves from.
- `src/architecture/organization-scope.test.ts` checks that every query on a table with an `organization_id` filters by it. A statement that cannot (a worker's sweep over every organization) goes in `UNSCOPED` under its reason.
- `src/architecture/import-layers.test.ts` checks the same layers on the file an import reaches, however it is spelled, and keeps `src/` and each context to their known folders.

The boundary tests keep shrink-only lists of the places that broke a rule when it arrived. When you fix one, delete its entry; the test fails until you do.

Client code that needs a server rule or limit imports it from the context's `domain/` (or `application/limits.ts` in grid) instead of copying the number. A new enrichment vendor follows the steps in [the grid README](src/contexts/grid/README.md#adding-an-enrichment-vendor).

UI work follows [DESIGN.md](DESIGN.md) for tokens, components and layout, and [PRODUCT.md](PRODUCT.md) for the words the screens use. Background on why the code works the way it does: [docs/decisions.md](docs/decisions.md) and [docs/database.md](docs/database.md).

## Tests

```bash
pnpm verify
```

`pnpm verify` runs types, lint, the schema drift check and every test side by side, against a throwaway Postgres that it starts in Docker and removes. A path limits the tests: `pnpm verify src/contexts/grid src/architecture`. A path that matches no test file stops the run. So does a skipped test, a `.only` or a test without an `expect`. The parts also run alone:

```bash
pnpm typecheck
pnpm lint
pnpm test:unit
```

`pnpm test:unit` skips the integration tests. `pnpm test` runs all of them and refuses to start until `TEST_DATABASE_URL` points at a migrated Postgres 17:

```bash
docker run -d --name miasdr-test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=miasdr_test -p 127.0.0.1:55432:5432 postgres:17
export TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/miasdr_test
DATABASE_URL=$TEST_DATABASE_URL DATABASE_SSL=disable pnpm db:migrate
pnpm test
```

Rules that must hold for any order of events get a property test with `fast-check`, as `tables/_lib/data/grid-sync.test.ts` does for loads and polls. Break the rule on purpose once and see the test fail.

Some tests read the docs, so a docs edit can fail them:

- `docs-links.test.ts` checks every relative link and anchor in the Markdown files.
- `docs-vocabulary.test.ts` checks the Terminology list in PRODUCT.md and the vocabulary tables in docs/decisions.md.
- `feature-map.test.ts` checks that `docs/feature-map.md` names every page and browser spec, and that the layer lists here and in docs/decisions.md match the code.
- `env-docs.test.ts` checks that `.env.example`, `docs/configuration.md` and `src/shared/env.ts` name the same variables.

### End-to-end

```bash
pnpm exec playwright install chromium
pnpm e2e
```

`pnpm e2e` builds the app twice (a test build and a production-like build), starts both with fake providers and their own database, and runs the Playwright specs in `e2e/`. It needs a Postgres it can create databases on: set `E2E_PG_URL` to an admin URL, or start one on the default port 55437. A skipped spec, or one that passes without an `expect`, fails the run. The specs run in file order on one worker. Nearly every spec seeds what it needs and runs alone: `pnpm e2e -- 35-deals`. [The feature map](docs/feature-map.md#running-some-of-the-specs) names the two that do not, and the specs of each feature. `E2E_SKIP_BUILD=1` reuses the last builds, and arguments after `--` go to `playwright test`. The header of `e2e/run.mjs` lists the other options.

Timing runs stay out of the suite and live in `scripts/bench`: the grid change feed, grid sort, the lead list on 10,000 leads, and the read indexes. Run them with `pnpm vitest run -c scripts/bench/vitest.config.mts` and `TEST_DATABASE_URL` set; each file's header names its size variables. Live enrichment vendor calls live in `scripts/smoke` and need your own keys; see [Enrichment providers](docs/setup/enrichment.md#verification-of-these-adapters).

`scripts/ci-local.sh` runs the whole CI pipeline (install, typecheck, lint, migrate, tests, schema drift, build, client bundle, e2e, Docker image check) against a throwaway Postgres. Run it before you push a larger change.

## Before you open a pull request

- A bug fix comes with a test that fails without the fix.
- A schema change needs a Drizzle migration (`pnpm exec drizzle-kit generate`). A migration that changes existing rows also needs a test over that data. "Adding a migration" in `docs/database.md` lists the steps. Released migrations never change.
- A behavior change or design choice updates the matching section of `docs/decisions.md`. State what the code does today and check each claim against the code.
- Do not commit secrets, `.env` or files under `secrets/`.

## Style

- Match the surrounding code and its naming.
- Keep a module under 700 lines of code (ESLint `max-lines`). Split a larger one by use case and keep the old path as the entry that re-exports it, as `deals/application/deals.ts` does.
- Write comments and docs in plain English with active voice. Say what the code does and why. Skip filler.
- Keep user-facing messages specific: name the field, the limit or the next step.

## Reporting problems

Open an issue for bugs and feature ideas. Report security problems privately, as described in [SECURITY.md](.github/SECURITY.md).

## License

MiaSDR is licensed under the GNU Affero General Public License, version 3 or later (`AGPL-3.0-or-later`, see [LICENSE](LICENSE)). By contributing you agree your work ships under it.
