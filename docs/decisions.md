# Decisions

How MiaSDR works and why, by area. Each section states what the code does today. The code wins when the two disagree; fix this file in the same change.

## Scope and principles

### Product

- MiaSDR is an outbound tool first: Leads, Campaigns, Inbox, Actions, Tables and Analytics. The CRM part stays small: a Pipeline of deals, Contacts and Companies.
- Self-hosting with Docker Compose is the primary target. Hosted platforms stay usable through the external tick route and `DATABASE_SSL`.
- Email goes through Gmail, with a Google Workspace service account that has domain-wide delegation, behind the `MailboxProvider` port. LinkedIn goes through one of four vendors behind the `LinkedInGateway` port: Unipile, Edges, gtm-api or Linked API. None of them is part of MiaSDR, so LinkedIn needs a plan with one of them.
- WhatsApp and calls are out of scope.

### Principles

- Every send has someone answerable for it: the person who pressed Send in the Inbox, or an agent working with an `mcp:send` token that a person created, where an owner or admin turned agent sending on. AI jobs write classifications and drafts and hold no mailer. Campaign steps send on their own once a person starts the campaign.
- Use cases own the rules and the permission checks (`application/`). Route wrappers fix the order of checks and map errors; they never replace a use case check.
- Every business row belongs to one organization, and every query filters by it. An id of another organization answers 404, the same as an id that does not exist.
- A provider call has three outcomes: accepted, refused (`definite`) or unknown. The code claims the work in the database before the call and never retries an unknown outcome on a guess; a reconciler or a person settles it.
- Attribution stores `users.id`. Secrets and tokens are compared in constant time.
- Each bounded context lives in `src/contexts/<name>/` with three layers. A large context splits into subdomains with the same three layers each: `outreach/email` and `outreach/linkedin`; `conversations/ai`, `conversations/actions` and `conversations/after-reply`. What both subdomains share stays at the context root. `domain/` is pure and unit tested. `application/` holds ports and use cases that take an `Actor { userId, organizationId, role }`. `infrastructure/` holds the Drizzle adapters and the composition of each context. Wiring across contexts lives in `src/composition`.
- Contexts form layers, lowest first: identity, tenancy, agent-access, integrations, ai, brain, people, outreach, conversations, then deals, grid and analytics, then mia. The people context owns leads, contacts and companies; it is named after its `people` table, not one lifecycle stage. A context imports only lower layers, so the graph has no cycle. When a lower context needs a higher one, it declares a port and `src/composition` passes the implementation in: outreach files received mail through `InboxFiling` (`outreach/application/inbound-ports.ts`), which `src/composition/inbox-filing.ts` binds to conversations. `src/architecture/context-dependencies.test.ts` enforces the layers.
- Tenancy holds organizations, members, invitations, channel settings and the audit log. Agent access (`src/contexts/agent-access`) holds what lets an agent act: MCP tokens and consent choices, the MCP settings and their policy, the daily limits, request counts and the activity log. It sits above tenancy and reads roles and members as other contexts do. A member change has to take the agent-send lock and a removal has to revoke tokens, so tenancy declares `MemberAgentAccess`, its member store requires one, and `src/composition/members.ts` binds it. Two parts stay where their tables are. Identity keeps the OAuth server and `endOAuthGrantTx`, because `auth.ts` builds on them and identity owns the OAuth tables. Outreach keeps `pauseAgentStartedCampaigns`, because it owns `campaigns`. The routes stay under `/api/mcp` and `/api/settings/mcp`.
- `src/app` reaches a context's infrastructure only through its composition files, which hand out wired deps, and identity's session and auth modules (`src/architecture/app-boundaries.test.ts`).
- A table belongs to the context whose `schema.ts` declares it, and only that context writes it. Lower-layer tables may appear in a join; a higher layer's tables are read through that context's read model (`src/architecture/table-ownership.test.ts`). Both tests carry a shrink-only list of older exceptions. Read predicates that every context applies to shared tables, such as `src/platform/db/genuine-inbound.ts`, live in `src/platform/db`.

### Read models

- `src/read-models` holds screen reads that join the tables of several contexts. The tiers run, lowest first: `shared`, `platform`, the contexts, `read-models`, `src/composition`, then `src/app`. A read model imports contexts and platform; no context, `platform` or `shared` file imports it, and it imports neither `src/composition` nor the UI (`src/architecture/context-dependencies.test.ts`). From a context it imports only `domain/`, the schema files and the modules on a short list with reasons (`READ_MODEL_IMPORTS`, empty today); a use case or a writer such as `deleteDoNotContactTx` stays out. It reads any context's tables and writes none (`src/architecture/table-ownership.test.ts`): the write scan matches `insert`, `update` and `delete` through a namespace import and with spaces inside the parentheses.
- `lead-activity.ts` defines the lead facts that live in outreach and conversations once: campaign membership, Replied, conversation, last contact and reply group. `activityCondition` is the filter's half of them, `readLeadStatuses` the status's half. `readLeadDetailActivity` reads the enrollments, the campaign sends and the newest conversation for the lead and contact pages; it shares its enrollment select with `readLeadStatuses`. `lead-filter-options.ts` reads the filter dropdown values.
- The people context keeps the conditions on its own tables and takes the activity half as a required argument: `createListLeads`, `createLeadRepository` (count, matching ids, export), `createLeadDeleteStore` (delete by filter) and `createReadLeadNeighbors`. `createLeadRepository` also takes `ReadLeadDetailActivity` and joins it with people's fields in `get`, so the people context reads only its own tables. `src/composition/leads.ts` passes `activityCondition` and `readLeadDetailActivity`, so no lead read can run without the Replied or campaign filter, and `tsc` refuses a wiring that leaves either out. Pages and routes take `leadDeps`, `listLeads`, `readLeadNeighbors` and `leadActivityDeps` (the reads of `readLeadActivity`) from there.
- Nothing is denormalized for these reads: more than twenty paths write the facts.

## Platform

### Stack

Node 22 or newer, pnpm 10, Next.js 16.4 (App Router, `output: "standalone"`), React 19, Drizzle ORM on postgres.js, PostgreSQL 17 or newer, Better Auth 1.7, Zod 4, shadcn/ui on Base UI with lucide icons and react-day-picker under the calendar, Vitest and Playwright. License: AGPL-3.0-or-later. XLSX parsing uses `read-excel-file` and `fflate`; `xlsx` (SheetJS on npm) stays out because of its advisories.

### Rendering and build

- `cacheComponents` is on. Anything that reads the session, `params`, `searchParams` or the database renders inside `<Suspense>`, and server components and the route wrappers that read the database call `connection()` first, so `next build` never touches the database or prerenders a GET handler.
- `env()` validates the environment on first use, not at import, and `auth()` builds Better Auth on first use. A build needs no secrets.

### Request gate and session

- `src/proxy.ts` checks only that the Better Auth session cookie exists. Public prefixes: the auth pages, `/unsubscribe`, `/api/outreach/unsubscribe`, `/api/auth`, `/api/setup`, `/api/health`, `/api/jobs/tick`, `/api/webhooks` and `/api/mcp` (these three check their own secrets and tokens), and `/.well-known`, which an MCP client reads before it has a token. Without a cookie an API path answers 401 JSON and a page redirects to `/sign-in?next=<path>`. The proxy forwards the path in `x-miasdr-path`.
- `resolveOrgContext()` (`identity/infrastructure/session.ts`) validates the session and re-reads the member's role from the database on every request, so a removal or role change applies at once even though Better Auth caches the session cookie for 2 minutes. If the session's active organization has no membership, it falls back to the oldest membership without writing the session back.
- `requireOrgContext()` serves pages: an expired session redirects to `/sign-in?next=<x-miasdr-path>`, a user with no membership to `/sign-in?error=no-organization`.

### Route wrappers and error mapping

| Wrapper (`src/app/_lib/api.ts`) | Use |
|---|---|
| `withActor(run)` | Signed-in member of an organization. 401 otherwise. |
| `withAdmin(message, run)` | Owner or admin. Throws `ForbiddenError` before `run` parses the body, so a member with a malformed body gets 403, not 400. |

| Error (`src/shared/errors.ts`) | Status | `code` |
|---|---|---|
| No session (the wrappers and the proxy) | 401 | `unauthenticated` |
| `NotFoundError`, and a Postgres `22P02` (path id that is not a UUID) | 404 | `not_found` |
| `ForbiddenError` | 403 | `forbidden` |
| `ConflictError` (its `details` merge into the body) | 409 | `details.code`, else `conflict` |
| `PayloadTooLargeError` | 413 | `payload_too_large` |
| `ValidationError` (message plus `issues`), and its subclasses `CsvError` (`platform/files/csv.ts`, an unreadable upload) and `ImportInputError` (`people/application/import-leads.ts`, no rows, too many rows, a broken mapping) | 422 | `validation` |
| `ZodError`, `SyntaxError` from `request.json()` | 400 | `bad_request` |

- Every protected handler goes through a wrapper. `src/architecture/route-wrappers.test.ts` checks imports: no file under `src/app/api` or `src/app/_lib`, and no `route.ts` elsewhere in `src/app`, imports the Better Auth module or reaches `identity/infrastructure/session.ts` other than through `_lib/api.ts`, at any depth. Its shrink-only list names one file: Better Auth's `auth/[...all]` handler.
- A `Response` that `run` returns (a CSV file, a stream) goes out unchanged. Any other value is the JSON body, and `undefined` is 204.
- Handlers parse the body inside the wrapper's callback, so a malformed body answers 400 instead of 500.
- The lead import routes (`/api/leads/import`, `preview`, `summary`) moved into `withActor` and answer 422 where they answered 400: an unreadable file, an import the file or mapping cannot make, a missing file and a missing or invalid mapping. A file over 5 MB still answers 413. A 409 now merges the `ConflictError` details into the body, as every other route does; before, the import answered `{ error }` only. The import wizard reads `error`, so it shows the same message.
- Use cases keep their own `requireAdmin` checks for callers that skip the routes, such as jobs and tests.
- A role string can hold several roles, comma separated. `isOwnerOrAdmin` in `tenancy/domain/roles.ts` reads it.

### API errors and contract types

- Every error response the browser reads has the shape `{ error, code, ...details }`, written by `apiError` in `src/app/_lib/api-errors.ts`. `error` is a sentence for a person; `code` is a stable word the browser branches on. The route wrappers, the proxy's 401, `invitations/[id]` GET (401, and 404 `not_found` next to the view's `state`), `/api/setup` (409 `already_set_up`, 400 `bad_request`), `/api/outreach/unsubscribe` (400 `invalid_link`), `/api/linkedin/webhooks/setup` (500 `server_error`) and `/api/jobs/tick` (401) all write it. The 401 says "Sign in to continue." Better Auth's own endpoints under `/api/auth` keep Better Auth's body with its upper-case `code`. Webhooks and the dev-only routes answer machines and keep their bodies.
- A 409's use-case code survives: `try_again`, `stale_version`, `already_converted`, `company_changed` and the rest stay as the use case names them.
- `callApi` (`src/app/_lib/api-client.ts`) returns `code` next to `error`. It owns the words of two codes: `unauthenticated` ("Your session expired. Sign in again.") and `try_again`. `apiMessage(code, subject)` gives those sentences with a person or company named. Screens with a more specific next step keep their own sentence: the deal pages and the board branch on `stale_version`, reload, and say what to check before saving or moving again. For every other code the browser shows the server's `error`, since it can carry data the browser cannot rebuild (`${count} deals`). A 401 without a body counts as `unauthenticated`. No client code compares `error` text.
- The two public screens that call our API (setup, unsubscribe) go through `callApi` too, and neither answers 401. Better Auth calls go through `authClient`.
- Browser code calls the API through `callApi`. `fetch` stays only in `callApi`, in `downloadFile` (`src/app/_lib/download-file.ts`), which saves the file a route answers, and in the reader of Mia's answer stream. `src/architecture/client-imports.test.ts` holds that list.
- Client components take request and response types from the use case with `import type` (`ImportReport`, `ConvertPreview`, `BulkCreateResult`, `BulkDncResult`, `DncResult`, `ConnectResult`, `TestSendResult`, `UploadBatchReport`, `EnrichmentPreview`); no client copy of them exists. There is no shared contracts module.
- Values the browser shares with the server (limits, refusal sentences) live in leaf `application/` modules that load nothing but `domain/` and `src/shared`: `people/application/conversion-terms.ts` (`MAX_CONVERT_PREVIEW_IDS`), `people/application/lead-delete-terms.ts` (the lead delete sentences), `deals/application/deal-limits.ts` (`MAX_BULK_CONVERT_IDS`) and `conversations/application/dnc-limits.ts` (`MAX_BULK_DNC_IDS`). `src/architecture/client-imports.test.ts` walks the value imports of every `"use client"` file at any depth: from `src/contexts` they may reach `domain/` and leaf `application/` modules, plus identity's `auth-client.ts`; never `src/platform`, `src/composition`, other infrastructure or a database package. After `pnpm build`, `scripts/client-bundle-check.sh` checks the output: no browser chunk holds drizzle-orm or postgres code.

### Change actions

- A screen sends a change through `runApiAction(callApi(...), { refresh, onConflict, expectData })` (`src/app/_lib/api-action.ts`). It returns a success with `data` or a failure with one sentence in `error`, and never throws.
- A success carries `data: T | null`, since a change can answer 204. A screen that reads the answer passes `expectData: true`; a success without a body then comes back as a failure: "The server sent back nothing to show. Reload the page and try again." A preview sent as POST uses it too, so the sentence claims no change.
- `refresh` (the page's `router.refresh`) runs after a success and after a 404 or 409, since those say the page shows something the server no longer holds. A 401, a refused input and an unanswered call leave the page alone, so the person keeps what they typed. A screen whose success navigates away passes no `refresh` and reloads from `onConflict` when a conflict needs it.
- `onConflict` maps a 409 code to the screen's own step. A handler that returns a sentence replaces `error`: the deal pages use it for `stale_version`, the person and company screens for `try_again` with the name, setup for `already_set_up`.
- A ConfirmDialog's `onConfirm` passes the result through `orThrow`, or `toastOrThrow` with a success toast (`src/app/_lib/use-api-action.ts`). A refusal rejects, and the dialog stays open with the reason.
- `useApiAction()` holds a screen's busy state per key: `run(key, work, tag)` marks `key` busy and drops any call on the same key while it runs, with a ref, so a double click sends one request and other rows keep working. Actions that would conflict on one item share the item's key: Retry and Dismiss of a row, Resend and Revoke of an invitation, a list's order and its archive or delete dialogs, a campaign's status changes, every pick decision on a thread (they all save the one open draft). `isBusy(key)` disables the item's controls and `busyTag(key)` labels the one that runs. A ConfirmDialog whose change shares a key runs under it and disables its confirm while the key is busy. `toastResult` shows the outcome of an action outside a dialog.
- `src/architecture/change-actions.test.ts` holds the rule: in a `"use client"` file, a `callApi` with any method but a literal `"GET"` is the first argument of `runApiAction`. Its shrink-only list names the files that keep their own handling: the Actions queue, which shows a refusal per row, and the reply send, reply draft and after-reply controls of a thread. Tables sends its requests through `gridRequest` and `cellRequest`.
- `runApiAction` has unit tests; the hook has none, since vitest runs in node without a DOM. The e2e specs of each screen cover the wiring.

### Browser timers and loading

- A component starts no timer of its own. `usePageRefresh(active)` (`src/app/_lib/use-polling.ts`) reads the page's server data again while the server works on something the page shows; `usePolling` runs any other repeated read. A tick starts after the one before it finished, a hidden tab skips its ticks and catches up when it shows again, and `limitMs` ends the watch. The LinkedIn connect check keeps running in a hidden tab, because the sign-in happens in another one.
- `useLoad(load, { active, delayMs, again })` (`use-load.ts`) loads a client screen's data and waits for typing to stop. `load` returns a function that shows the answer, and the hook calls it only when no newer load began, so a slow answer never replaces a newer one. ESLint refuses a request, an `await` and any promise inside an effect, and `src/architecture/effect-requests.test.ts` follows the functions an effect calls into other files.
- A listener that needs the latest props or state uses `useEffectEvent`. ESLint refuses an effect without a dependency list, and one that listens, observes or opens a stream without a cleanup that stops it.
- `randomId` (`random-id.ts`) makes an id in the browser, where `crypto.randomUUID` is missing over plain HTTP. `downloadFile` (`download-file.ts`) saves a file and reports a refusal.
- `useAfterRender` moves focus to something the new state shows, after the commit that shows it. A bare animation frame can run before that commit. `pageChannel` (`page-channel.ts`) lets one component ask another for something, such as "open Stop contacting", with a typed message; a `window` event has no type and no owner.
- The open table's sync with the server (cursor, totals, which load is the newest) is plain code in `tables/_lib/data/grid-sync.ts`. Its test runs loads and polls whose answers arrive in random order. A poll that a load overtook is dropped: it would bring back rows the load no longer holds.
- ESLint refuses timers, idle callbacks and window events elsewhere in `src/app` and `src/components`. One exception carries its reason: the line a settled Actions row leaves behind for six seconds.

### Lint and type rules

- `eslint.config.mjs` holds the import and syntax rules as named constants, because a later block replaces the options of an earlier one. `src/architecture/lint-rules.test.ts` seeds each violation in each part of the tree and expects the rule to report it.
- Lint runs with types: a promise nobody waits for, a switch that misses a union member, a needless assertion and a deprecated call are errors. Warnings fail the run.
- Raw SQL takes a value only as a bound `${value}`; the name of a table or column goes through `sqlName`. Advisory locks have their keys in `lockKeys` and are taken with `advisoryLockTx`, so no two features share a key by accident. A parameter named `tx` is a `DbTx`, never the pool.
- A value that a person changes again before the last save came back (an enrichment table's view, the order of tabs) is saved with `orderedSaves`: one save after another, and a read that overlapped a save does not put the older value back.
- A cast through `unknown` or to `never` is an error. A raw query's rows go through `rowsOf<T>()`, where `T` names the columns: a record of unknowns does not compile, a process-wide singleton through `processGlobal<T>()`. The few casts at an SDK's edge carry a disable comment with the reason.
- `domain/` reads no clock, no random source, no file and no environment: it takes them as arguments.
- `env()` is the one reader of the environment. The switches of `src/shared`, the start-up checks and the cron secret read `process.env` themselves, because they run before `env()` or must work when it fails (`ENV_READERS` in `eslint.config.mjs`).
- `sameSecret` (`src/shared/same-secret.ts`) compares every secret, signature and stored hash. ESLint refuses `===` on a value with such a name.
- One helper owns each of these, and ESLint refuses a copy: `isUuid`, `likeContains`, `countOf`, `errorText`. `must(value, what)` replaces a `!`.
- A screen branches on the `code` of a refusal, never on its words.
- `src/architecture/module-state.test.ts` refuses a value that a module changes after it loads, unless its list says why one process may keep it.
- One module owns each piece of time arithmetic: `DAY_MS` in `src/shared/utc-day.ts`, the clock and calendar of a zone in `src/shared/time-zone.ts`, dates for people in `src/shared/format-time.ts`. ESLint refuses a second day constant or zone clock.
- A raw `fetch` on the server stays in the adapters that `FETCH_ADAPTERS` lists. A URL from a person or a model goes through `safeRequestBytes`.
- Server actions are out: a `"use server"` function is a public endpoint that the route matrix does not call. A `route.ts` lives under `src/app/api`, except the four OAuth metadata routes.
- Every `eslint-disable` names its rule and gives a reason, and one that no longer suppresses anything is an error.
- `src/architecture/import-layers.test.ts` checks the layers on the file an import reaches, so a relative path, `import()` or a re-export does not pass. It also fails on a new folder under `src/` or inside a context until a rule covers it.
- `src/architecture/organization-scope.test.ts` asks every query on a table with an `organization_id` for that filter, and lists by reason the statements that go without. A join of two organization columns ties the tables to each other and is no filter. The client has no `db.query`, and ESLint refuses `$count`, because the scans do not read them. `src/architecture/status-guards.test.ts` asks every status write for the statuses it moves from. Both read the syntax tree (`db-statements.ts`), so an alias or an interpolated table does not hide a statement.
- `src/architecture/unused-exports.test.ts` fails on an export that no product code imports. `src/architecture/docs-names.test.ts` fails on a document or comment that quotes a name the code no longer has.
- `pnpm test` refuses to start without `TEST_DATABASE_URL`, since it would skip every integration test and still look green. `pnpm verify` brings its own database; `pnpm test:unit` runs the rest.

### Route matrix

`src/architecture/route-matrix/route-matrix.integration.test.ts` calls every exported handler of every `route.ts` under `src/app/api` in process, against Postgres and real Better Auth sessions, and runs `proxy()` for every path.

- Every route must appear in `ROUTES` or `PUBLIC_ROUTES` (`route-matrix-spec.ts`) with every method and path param described, or the test fails.
- A protected handler answers 401 `unauthenticated` without a session and 403 `forbidden` to a member where it is admin-only, also with a malformed body. A non-UUID or foreign id answers 404 `not_found`, a malformed JSON body 400 `bad_request`. It leaves another organization's rows unchanged and unlisted. A handler whose id is a credential (`invitations/[id]` GET) carries `idIsCapability`.
- `PERMISSION_AFTER_VALIDATION` in `route-matrix-allowlist.ts` is empty, and the test keeps it empty.

### Tenant scoping in the database

- Child tables reference their parents with composite `(column, organization_id)` foreign keys, so a row cannot point into another organization.
- `src/platform/db/schema-audit.ts` requires every public table to have `organization_id uuid not null`, a foreign key to `organizations` and an index containing the column. Exceptions sit in `NO_SCOPE` (Better Auth tables, `organizations`, `integration_credentials`), `NULLABLE_SCOPE` (`inbound_events`, `job_runs`) and `INDEX_DEBT`, each with a reason. A stale entry fails the audit, so the lists only shrink.
- `events`, `audit_log` and `messages` are append-only by trigger. `messages` accepts updates to `important` and `opened_at`. Deletes pass inside a cascade or in a transaction that sets `miasdr.allow_purge` to `on`.
- `recordAudit` (`tenancy/infrastructure/audit.ts`, the one writer of the table tenancy declares) writes an `audit_log` row inside the caller's transaction, so the row commits with the change. A use case passes the entry to its store, or writes through its own `tx`. The few that write it after the change, because the change spans transactions or calls another system, sit in `audit-transactions.test.ts` with their reason. `meta` never holds a secret.
- Organization deletion is disabled. Foreign keys to `organizations` cascade, which tests use for cleanup.

### Secrets at rest

Integration credentials use an AES-256-GCM envelope `v2:<keyId>:<iv>:<tag>:<ciphertext>` (`integrations/infrastructure/credential-crypto.ts`), keyed by HKDF over `INTEGRATION_CREDENTIALS_KEY`. Decryption also tries `INTEGRATION_CREDENTIALS_LEGACY_KEYS`. A pre-release `v1` format without a key id is gone: no install ever stored one. `pnpm credentials:rotate` (`scripts/rotate-credentials.mjs`, `--apply` to write) re-encrypts every row with the current key and lists rows it cannot open.

### Environment and boot

- `src/shared/env.ts` holds the schema. `ENV_VARIABLES` must match `.env.example` and the tables in `docs/configuration.md`; a test checks both directions.
- `flag()` reads booleans: `1/true/yes/on` and `0/false/no/off` in any case, unset or empty gives the default, any other word throws with the variable named. `PAUSE_OUTBOUND` is the exception: `src/shared/outbound-pause.ts` treats an unreadable value as paused and logs a warning at boot.
- `APP_URL` is reduced to its origin. A path, query, fragment or credentials fail validation, because MiaSDR has no `basePath`.
- `src/instrumentation.ts` at server start: validates `RUN_MIGRATIONS` and `EMBEDDED_SCHEDULER`, refuses PostgreSQL below 17 (`MIN_POSTGRES_MAJOR`, exit with the detected and required versions), applies pending migrations when `RUN_MIGRATIONS` is true and `NODE_ENV=production`, then starts the embedded scheduler unless `EMBEDDED_SCHEDULER` is false.
- `runMigrations` takes `pg_advisory_lock(724105302)` so replicas never race, then sets `lock_timeout` to 30 s so a table lock that an old instance holds fails the run in place of a boot that waits forever. It rethrows the database's own message for a failed statement. `pnpm db:migrate` (`scripts/migrate.mjs`) uses the same lock key and version floor for operators who set `RUN_MIGRATIONS=false`.
- Migrations live in `drizzle/`, generated by drizzle-kit, with raw SQL for triggers, deferrable keys, `ON DELETE SET NULL (column)` and partial indexes. Migrations roll forward only.

### Scheduler

- One `runTick` entry point runs every registered job inside a time budget (50 s by default). The embedded scheduler ticks every 60 s in process and never overlaps itself. External schedulers call `GET` or `POST /api/jobs/tick` with `Authorization: Bearer $CRON_SECRET` (GET exists because Vercel Cron sends GET).
- Every job claims its own work (`FOR UPDATE SKIP LOCKED` or a lease), so overlapping ticks and several instances are safe.
- `kickJob` (`src/platform/jobs/kick.ts`) lets a request start a job pass 25 ms after it responds. Without an embedded scheduler the kick does nothing and the next tick serves the work.
- Job details, retention and failure logging belong to "Jobs and data retention".
- The test-only routes `/api/dev/inbound` and `/api/webhooks/dev-fakes` answer 404 unless `testHelpersBuilt()` holds (outside production, or a bundle built with `E2E_BUILD=1`, which `next.config.ts` inlines), their runtime flag is set (`E2E_DEV_HELPERS`, `E2E_FAKE_CONTROLS`) and a fake provider is selected. The Docker image is built without `E2E_BUILD`.

## Identity and organizations

### First account and sign-up

- `/setup` creates the first user, the first organization and the owner membership in one transaction under an advisory lock, and answers 409 once any user or organization exists. An install with an organization and no users cannot run setup again, because that would add a second organization. Its operator restores a user from a backup or starts from an empty database. Setup marks the email verified (a new instance may have no mail provider) and stores the time zone in `channel_settings` `general` unless it is UTC. Then the form sends the owner to `/onboarding`.
- While no user exists, `/sign-in` and `/sign-up` redirect to `/setup`, and the `user.create.before` hook refuses every Better Auth sign-up (email and Google).
- After that, a sign-up needs an address with a pending, unexpired invitation. Rules: `identity/domain/signup-policy.ts`.
- An invited person reaches the form through `/sign-up?invitation=<id>`; the hook still checks the invitation by email. The verification link of an invited sign-up returns to `/accept-invitation/<id>`.
- Email and password need a verified address (`requireEmailVerification`, passwords of 8 characters or more). Google sign-in appears when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set; account linking trusts Google.
- Auth emails go through Resend when `RESEND_API_KEY` and `AUTH_EMAIL_FROM` are set; otherwise the server log prints them. Sends are not awaited, so response timing does not reveal whether an account exists.

### Better Auth surface

- The catch-all `src/app/api/auth/[...all]/route.ts` passes GET and HEAD. Any other method must match `ALLOWED_MUTATIONS` in `identity/domain/auth-endpoint-policy.ts`: sign-up, sign-in (email and social), sign-out, send-verification-email, request-password-reset, reset-password, `organization/accept-invitation`, `organization/reject-invitation`, and the endpoints an MCP client calls (`oauth2/token`, `oauth2/revoke`, `oauth2/register`). Everything else answers 403 with `code: "AUTH_ENDPOINT_NOT_ALLOWED"` for owners, members and visitors alike.
- The organization plugin runs with `disableOrganizationDeletion: true`, and `organizationHooks` refuse update, member role change, member removal and deletion. Renames, role changes and removals go through the tenancy use cases instead.
- Server code calls `auth().api.*` in process and skips the allow-list. A new browser flow that needs another mutation adds one entry and a test.
- Better Auth's built-in rate limiter guards sign-in, password reset and verification resend. It keeps counts in memory per instance and per client IP, and Better Auth enables it in production only. Behind a proxy it needs `X-Forwarded-For`.

### Roles and members

- Roles: `owner`, `admin`, `member` (`tenancy/domain/member-rules.ts`). Owners grant any role, admins grant admin and member, and members manage nobody. An owner alone changes or removes an owner, an organization keeps at least one owner, and nobody removes themself.
- Role changes and removals run in one transaction that locks the organization's member rows `FOR UPDATE`, so two requests cannot both pass the last-owner check. A removal clears `active_organization_id` on the removed user's sessions for that organization.
- Any member can list members. Listing, sending and revoking invitations needs an owner or admin.
- Every organization setting is an owner or admin write: reply handling, reply types, AI instructions, pipeline stages, custom fields, sending rules, mailboxes, LinkedIn and integrations. The service refuses a member, and the route checks the role before it reads the body, so a member gets 403 and never a 400. Members read the same Settings pages without the controls.

### Settings structure

- Settings groups follow what a setting changes, and each setting has one home: You, Workspace, Sending, CRM, AI and Operations. `settings-nav-config.ts` lists what each holds.
- Integrations holds every API key: the AI provider and the enrichment providers. A table's Enrich dialog opens the same provider manager.
- A failed Gmail or LinkedIn delivery counts once, under Inbound events, which also replays the LinkedIn deliveries. Jobs counts AI jobs and tick failures. The LinkedIn page resets the daily counters.
- `/settings/email` redirects to `/settings/mailboxes` (307).
- Your account (`/settings/account`) is every member's own page: the name through Better Auth's `updateUser`, the password through `changePassword` (only for a password sign-in, with "Sign out on my other devices" on by default), and the sessions through `listSessions` and `revokeOtherSessions`. The sidebar's user menu links to it. The email address does not change there.
- The organization pause (`PUT /api/settings/sending-pause`, owner or admin) stops campaign emails, LinkedIn actions and agent replies for one organization and writes `organization.sending_paused` or `organization.sending_resumed` to the audit log; see "Pause all sending" in docs/operations.md.
- The suppression list page (`/settings/suppression`) lists `suppression_list` for every member and searches by address. Owners and admins paste up to 500 addresses (reason `manual`, `added_in_settings` true), each through `suppressEmail` in its own transaction, eight at a time, so it stops unfinished sequences on every channel like Suppress in the Inbox. Only a row with `added_in_settings` can be removed. Unsubscribes, bounces and the other `manual` rows (Suppress on a stop request, deleting a person marked do not contact) stay, because a person asked not to be contacted. Removing revives nothing. Both write `suppression.added` or `suppression.removed` to the audit log.
- MCP tokens (`/api/settings/mcp/tokens`): any member creates personal tokens for themselves, at most 10 live ones, each valid 90 days, while the organization has MCP on. A token reads (`mcp:read`), reads and makes changes (`mcp:write`), or also sends (`mcp:send`). A member creates a write or send token while the organization's `memberWriteTokens` is on (the default); turning it off drops write and send from members' tokens on their next call, and owners and admins keep theirs. A send token needs agent sending on ("Agent sends") and stores the organization's `agentSendEpoch`. The answer shows the secret once; the table keeps its SHA-256 hash and last four characters. A member revokes their own tokens, and an owner or admin revokes anyone's or all of them. Each change writes an `mcp.*` audit row without the secret.
- MCP agent actions: each write tool calls the use case a person's button calls, with the token's person as the actor and `via` set. The events those use cases write carry `meta.via` (token id and name, client name): reply type changes, AI pick confirms and undos, assignment, close and reopen, manual drafts and discards, and deal moves and edits. A draft an agent writes or asks for keeps `written_via_token_id`, and the inbox shows "Written by an agent ({token name})" until a person edits it. Notes and tasks keep the person as their author; the activity log names the token. Every tool call writes one `mcp_tool_calls` row with the ids it named and the error code, never the call's text.
- MCP write limits: per token, 20 changes a minute, 60 AI drafts an hour (`request_ai`, `regenerate`), 10 imports an hour, 10 sent replies a minute and 10 campaign starts an hour, besides 60 requests a minute. A refused call is a `rate_limited` tool error with `retryAfterSeconds`. An agent adds leads only to a draft or paused campaign, changes senders only of a campaign that is not running, and imports up to 500 rows and 256 KB per CSV.
- The audit log page (`/settings/audit-log`, owner or admin) lists `audit_log` newest first with the actor's current name, filtered by the action's area (the part before the dot).
- A pending invitation offers Resend (or New link without an email service). It sends a new invitation to the same address and role, which cancels the old one and starts a fresh 7 days.
- Organizations have no delete and no leave in Settings. "Nobody removes themself" (Roles and members) still holds; an owner hands over by giving another member the owner role.

### Invitations

- `inviteMember` checks `canGrantRole`, normalizes the email, refuses an existing member (409) and calls Better Auth's `createInvitation` in process. Invitations expire after 7 days, and a new invitation cancels pending ones for the same address.
- Revoke sets `canceled` and needs a pending invitation (409 otherwise).
- `/accept-invitation/[id]` states come from `deriveInvitationState` (`tenancy/domain/invitation-state.ts`): ready, wrong-account, expired, used, declined, not-found, plus anonymous. A canceled invitation reads as not found, and an id that is not a UUID never reaches Postgres.
- A viewer whose email differs from the invited address learns the organization name and nothing else, whatever the status. `GET /api/invitations/[id]` answers 401 without a session.
- Better Auth checks on accept and decline that the invitation belongs to the signed-in user, and accept sets the active organization.

### One organization per install

- `/setup` creates the one organization. Nothing in the app creates a second one or moves a session between organizations, so there is no switcher and no organization header on API calls.
- Better Auth's organization plugin refuses creation with `allowUserToCreateOrganization: false` and a `beforeCreateOrganization` hook. The hook also covers a server call that names a user, which skips the option. Over HTTP, `/organization/create` and `/organization/set-active` are off the endpoint allow-list as well.
- An invitation only ever points at the install's organization, so nobody belongs to a second one.
- The database does not hold the limit, so setup checks for an organization under its advisory lock. A singleton unique index would refuse the test fixtures, which insert several organizations to prove isolation. `organization_id` stays on every table and every query filters by it. `src/architecture/single-organization.test.ts` fails if code outside the setup store inserts an organization.
- The slug comes from the name at setup and stays read-only because invitation links carry it.
- A fresh session opens in the user's oldest membership (`session.create.before`).

### Password reset

- `/forgot-password` and `/reset-password` use Better Auth's `requestPasswordReset` and `resetPassword` through the verification email path. Known and unknown addresses get the same response. The token is single use and expires after 1 hour, and `revokeSessionsOnPasswordReset` ends every session of the user.
- A reset does not verify the address. `/reset-password` sends `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, because the token sits in the query string.

### Onboarding checklist

- `/onboarding` derives every step from tables (`tenancy/domain/onboarding.ts`). Tenancy reads its own facts in `drizzle-onboarding-store.ts`; the AI status, the campaign counts and the reply counts come through ports that `src/composition/onboarding.ts` wires:

| Step | Done when |
|---|---|
| Connect a mailbox | a `connected` mailbox exists; mailboxes with none connected show attention |
| Import leads | any `people` row with lifecycle `lead` |
| Start a campaign | any campaign past `draft`, whoever started it |
| Send your first email | a `sends` row with kind `campaign`, channel `email` and status `sent` |
| Get your first reply | an inbound `messages` row that is not an auto-reply, on any channel |
| Connect LinkedIn (optional) | a `connected` `linkedin_accounts` row |
| AI key (optional) | AI that can run: any connected AI provider with a readable key and a model, or the demo stand-ins |

- Required steps come first. An owner or admin can hide the guide (`POST /api/onboarding/dismiss`), stored per organization in `channel_settings` channel `onboarding` as `{ dismissedAt, dismissedBy }`. Hiding removes the sidebar count; the page stays reachable by URL.
- The fake provider marks its message ids with `fake-`. A send or reply with that mark counts only while `MAILBOX_PROVIDER=fake`, so demo mail on an install that later moves to Gmail proves nothing. No flag is stored: every step reads the tables.
- After the first send and the first reply, the guide leaves the sidebar and the command palette for everyone, and the page says so. The URL still answers.

### Organization settings and time zone

- `PATCH /api/settings/organization` (`updateOrganization`): the owner renames; owners and admins set the time zone, the unknown-sender AI cap and the default phone country. Settings, Organization edits the name, zone and phone country; Settings, Reply handling edits the AI cap through the same endpoint. Each change writes an audit row (`organization.renamed`, `organization.timezone_changed`, `organization.ai_cap_changed`, `organization.phone_country_changed` with `from` and `to`) in the same transaction. A value equal to the current one writes nothing.
- The zone lives in two places: `channel_settings` `general.timeZone`, which the send engine, analytics and the day logic read, and `organizations.timezone`. Organization settings (tenancy) is the one writer and writes both in one transaction. `PATCH /api/settings/email-rules` saves the pace only. Reads prefer a valid `general` value.
- A mailbox without its own working hours follows the organization's zone. Its settings dialog offers Organization hours, which saves `workingHours: null`, or Custom hours.
- `canonicalTimeZone` (`src/shared/time-zone.ts`) maps legacy ICU ids such as `Asia/Calcutta` to current IANA names at every write and at the reads that feed SQL or day math. An unset or unknown zone means UTC.
- The UI prints timestamps in the organization's zone with the UTC original in a tooltip: `<Time value />` in JSX, `formatDateTime(value, zone)` elsewhere (`components/shell/org-time-zone.ts`, `src/shared/format-time.ts`). The output never depends on the viewer's locale or zone. A filter labelled UTC keeps UTC.

## Leads

### Model

- One `people` row per human per organization, unique by email (`people_org_email_uq`) and by LinkedIn slug (`people_org_linkedin_uq`). `lifecycle` is `lead` or `contact`. The Leads screens list leads; contacts, conversion and companies belong to "Deals and CRM".
- A lead needs an email or a LinkedIn profile. Companies are shared `companies` rows keyed by domain, so the lead form never renames an existing company: a different name answers 422 "Rename {Company} on its company page."
- `updateLead` applies the import normalizers to a form edit. An empty field clears the stored value, unlike import. An email or profile another person holds answers 409 and names that person.

### Import

- Parsing is server side and stateless. `POST /api/leads/import/preview` returns headers, row count, up to three example values per column and a guessed mapping. `POST /api/leads/import/summary` is a dry run: same lock, same plan, rolled back. `POST /api/leads/import` takes the file again with the mapping. `GET /api/leads/import/sample` serves a sample CSV.
- Limits: 5 MB (`MAX_FILE_BYTES`, 413 at preview) and 10,000 rows (`MAX_IMPORT_ROWS`). A larger file is refused whole.
- `parseSpreadsheet` picks CSV or XLSX by content, then by name. `xlsx.ts` guards the XLSX path: the zip signature is required (an OLE file, meaning old `.xls` or password-protected, gets its own message), `.xlsm`, `.xlsb`, `vbaProject.bin` and macro-enabled content types are refused, and the guard inflates the sheet parts alone, up to 64 MB declared in total. Leads read sheet 1, formulas never run (the cached value is read), and a sheet has at most 200 columns and 5,000 characters per cell.
- Identity: email, then LinkedIn slug, then a Sales Navigator or Recruiter member id stored as `raw.linkedin_member_id`. A row with none is invalid. A row whose identifiers belong to two existing people is a conflict and changes nothing. Two rows of one file that claim each other's identifiers are a file conflict.
- Merge rules: a non-empty cell replaces the stored value and an empty cell never erases. Duplicate rows in one file merge, later non-empty values winning. A full name without parts splits on the first whitespace run and fills empty parts only; the full name derives from first and last names when the file gives none. A matched person keeps its lifecycle, and an inserted person is a lead.
- Companies: a mapped domain wins. With a company name and a non-webmail email the import infers the domain (webmail list in `normalize.ts`), but an inferred domain never moves a lead that already has a company. Without a domain the company name goes to `people.raw.company`. A company LinkedIn column accepts `linkedin.com/company/` and `/school/` pages and fills an empty `companies.linkedin_url`. Other domains (aliases) resolve to their company before planning.
- LinkedIn URLs: the parser reads the URL host (`linkedin.com` and subdomains). A profile is stored canonical as `https://www.linkedin.com/in/<slug>/`. Other LinkedIn pages are stored as typed with a null slug, so they never reach the invitation flow. A profile replaces a stored non-person URL, never the reverse.
- Phones are stored as E.164. The country for numbers without a code comes from the file's override (checked with `normalizePhoneCountry`), then the organization's `defaultPhoneCountry` in `channel_settings` `general`, then `DEFAULT_PHONE_COUNTRY`.
- Each import runs in one transaction under `pg_advisory_xact_lock` on `leads-import:<org>`, so two uploads of the same addresses cannot collide on the unique indexes. A caller can pass `tx` (the Tables hand-off does), and the import commits with it. The LinkedIn search sink (`importFoundPeople`) takes the same lock; a search result fills empty names and the title of a matched lead and changes nothing else.

### Source data

- An unmapped column ("Do not map (keep as source data)") goes to `people.raw`, merged by key on re-import. Headers that start with "Company " go to `companies.raw` when the row has a domain.
- `RAW_LIMITS`: 100 keys, 100 characters per key, 2,000 per value, 16,000 in total. Rows that hit a cap count in `rawTruncatedRows`.
- `POST /api/leads/raw/map` ("Map this field") creates or restores a custom field and copies `raw[key]` into `custom` for every lead with the key and no value; `overwrite` replaces values. The raw key stays, and a second run changes nothing. Lead search does not read `raw`.

### Custom fields

- `entity_columns` is the registry for `people` and `companies`; values live in `people.custom` and `companies.custom`. Screen: Settings, Custom fields (`/settings/columns`). Routes: `GET`, `POST` and `PUT` (reorder) `/api/leads/columns`, `PATCH` and `DELETE /api/leads/columns/[id]`.
- Keys: `x_<slug>`, with a hash suffix for labels with non-ASCII characters (so `회사 규모` and `회사 이름` stay apart) and a numeric suffix on collision (`x_plan_2`). A rename changes the label and never the key.
- Names: trimmed, 1 to 60 characters, at least one letter or digit, unique ignoring case across archived fields too (409 names the archived one). Built-in fields cannot be renamed, archived or deleted.
- Any member reads the registry. Every change needs an owner or admin (`withAdmin` and the use case). Delete needs an archived field and strips its key from every row in the same transaction. Reorder takes the full list of active ids and answers 409 for a stale list.
- Every writer takes `leads-columns:<org>:<entity>` first. Import, map-raw and the lead form resolve labels through `resolve-custom-columns.ts`: a folded-name match reuses the stored key, and an archived match is restored for an owner or admin and refused with 409 for a member. The lead edit resolves labels before it locks the lead row, the same order as column delete and import.
- Import suggests `custom:<header>` for every unrecognized named header. The merge field is the camelCase label (`Job Title` gives `{{jobTitle}}`). The mapping step and `validateMapping` refuse labels over 60 characters, labels without a letter or digit and two labels that resolve to the same key or merge field.

### List, filters and export

- `LeadFilter` (`people/domain/lead-filter.ts`) is one parser for the page URL, the export, `GET /api/leads/ids` and bulk delete. A filter with no `lifecycle` lists leads; `contact` and `all` widen it.
- One condition serves the list, the count, "Select all matching", the export, delete by filter and the lead page's previous and next: people's own conditions plus `activityCondition` ([Read models](#read-models)). The last-contact bounds and the lead status read the same latest contact, so a lead found under a last-contact range shows a last contact on a day inside it.

| Param | Meaning |
|---|---|
| `q` | name, email, title, company, LinkedIn slug or pasted URL, phone digits (3 or more); LIKE escaped, 100 characters at most |
| `campaign`, `notCampaign` | `any`, `none` or a campaign id; a `removed` enrollment does not count |
| `email`, `linkedin`, `dnc`, `replied`, `hasConversation` | `yes` or `no` |
| `lifecycle` | `lead` (default), `contact`, `all` |
| `lastFrom`, `lastTo` | inclusive UTC dates on the last contact |
| `from`, `to` | inclusive UTC created dates |
| `source` | the exact value or the part before the first colon |
| `replyGroup` | group of the reply type of any of the person's conversations (Reply group) |

- Sort keys: name, company, title, email (lower-cased, nulls last) and created; the default is created descending, and the id breaks ties so pages never skip or repeat a row. Page sizes 25, 50 (default), 100 and 200 (`?size=`).
- "Select all matching" reads up to 5,000 ids. Bulk delete takes up to 5,000 ids, or a filter plus the count the person confirmed: an empty filter answers 422 and a changed count 409.
- `GET /api/leads/export` streams keyset batches of 1,000 rows on `(created_at, id)`, with the cursor as text so microseconds survive. The file is UTF-8 with a BOM. `csvCell` puts an apostrophe before a cell that starts with `=`, `+`, `-`, `@`, tab or CR. Custom fields follow the core columns and a "Source data" JSON column. `ids` (up to 200, `MAX_FILTER_IDS`) exports exactly those people and ignores the other keys and the lifecycle default.
- The visible column set is a per-user cookie `leads-columns-<user id>`, read on the server.

### Lead status

- `leadStatus()` in `outreach/domain/lead-status.ts` gives one state per lead, first match wins: replied (an inbound message, or a `replied` enrollment), in sequence (`active` in an active campaign), paused (`active` or `pending` in a campaign that is not active), queued (`pending` in an active campaign), finished or stopped (the newest ended enrollment is `completed`, or one of `STOPPED_ENROLLMENT_STATUSES`: bounced, suppressed, failed or cancelled), new (no enrollment, or removed ones only).
- Within a rule the newest `updated_at` wins, then the id. Last contact is the later of the latest outbound message and any enrollment's `last_sent_at`, removed enrollments included.
- A reply means a genuine one (`genuineInboundSql`): an auto-reply or an unverified bounce makes nobody Replied, stops no sequence and counts in no analytics, and an unverified bounce still counts as unread (`unreadMessageSql` in `conversations/infrastructure/inbox-sql.ts`, which the badge, the Unread view, the list rows and one thread's marks all read). `readLeadStatuses` (`src/read-models/lead-activity.ts`, see [Read models](#read-models)) fills a page of ids in two organization-scoped queries. The Leads list and the lead page both read it through `readLeadActivity`, so they show the same state. A contact carries no lead status.

### Reachability and do not contact

- Reachability is separate from lead status (`people/domain/reachability.ts`, read by `readReachability`): do not contact with reason and time, email open, suppressed or missing, LinkedIn open, blocked or missing. A suppressed address blocks email for every reason. `SUPPRESSION_BLOCKS` in the same file says which reasons also block LinkedIn: `unsubscribed` and `manual` do, because the person asked to be left alone, and `bounced` does not, because a bounce says only that the address is dead. A blocked LinkedIn shows crossed out with the reason on hover. A blocked channel refuses new enrollment, a restore and the next campaign step (`checkBlockers`); a person's own reply keeps its rules. `suppressAddressTx` keeps an address's row, and a request to be left alone replaces a `bounced` reason, so the list says what still holds.
- The people context owns `contact_policies` and `suppression_list` and is their one writer (`people/infrastructure/reachability.ts`). `stopContactTx` (`conversations/stopping/infrastructure/stop-contact.ts`) calls those writers and runs the follow-through in the same transaction; "One owner for stop" lists what each trigger ends. Clearing do not contact stops nothing and stays in the reply handling store.
- `setPersonDoNotContact` (conversations) is the one use case that sets or clears the flag; it writes the policy through people's `writeDoNotContactTx`. `POST /api/people/[personId]/dnc` sets or clears it; `POST /api/people/dnc` marks 1 to 200 people, one transaction each, reporting `already_marked`, `not_found` or `retryable`. Setting needs a reason (500 characters at most).
- Setting upserts `contact_policies` (source `human`) and, in the same transaction, sets the person's `pending` and `active` enrollments to `suppressed` with `stop_reason = 'do_not_contact'`, ends follow-up runs, retires open drafts and returns open reply handling to `action_required`. Clearing removes the flag and revives nothing. The flag applies to every channel, and the send engines check it again before each provider call.

### Delete

- A lead is refused, never cascaded, when any of these holds (`leadDeleteBlock` in `people/domain/person-delete-policy.ts`, first match wins):
  - a `sends` row with status `sending`, `sent` or `unknown` (`has_sends`);
  - a `pending` or `active` enrollment in an active or paused campaign (`in_active_campaign`);
  - a reply-handling `conversations` row or an `events` row, or `lifecycle = 'contact'` (contacts have their own delete) (`linked_conversations`);
- A lead whose sends all failed is deleted with those sends. The recent-send windows of a contact delete do not apply to leads.
- The refusal names the reason and points to do not contact. A bulk delete answers `summarizeDelete`: a count and a line per reason, the ids of the leads kept as `try_again` (a second delete can remove them, and the toast offers it), and whether do not contact applies to the rest. A deletable lead goes with its contact policy and its unsent enrollments.
- Deleting a person marked do not contact first copies the address to `suppression_list` (reason `manual`), so a later import cannot revive it. Setting do not contact writes history events, so a lead marked through the product counts as having history afterwards.

#### Lead delete order

`deleteLeads` (by ids or by filter) splits the people into batches of 500. Each batch runs in `personTransaction` with `retryOnce` and a 30 s statement timeout, in this order:

1. The outreach advisory lock of every person in the batch, in one statement (`lockPeopleOutreachTx`, the sort order of `lockPersonOutreachTx`). The reply stop takes this lock before the enrollments it stops and the event it writes, so the delete takes it first too.
2. The held-lock timeout (300 ms).
3. The `people` rows `FOR UPDATE` in id order. Ids of another organization or of a gone person drop out.
4. Their enrollments `FOR UPDATE` in id order (`lockEnrollmentsOfPeopleTx`). A send claim selects its enrollment `FOR UPDATE SKIP LOCKED`, so it skips these until the batch commits; a claim that already holds one makes the batch wait and then shows in the blockers.
5. The blockers: `leadOutreachBlockers` (outreach) and `peopleWithHistory` (conversations), ranked by the policy.
6. `suppressDoNotContactAddressesTx`, then `purgeUnsentEnrollments` (the failed sends, then the enrollments; `sends` points at enrollments with NO ACTION), then the `contact_policies` rows and the `people` rows.

A batch that fails on a lock twice or past the statement timeout rolls back and runs again one lead at a time, so one held row keeps back only its own lead, which comes back as `try_again`. A foreign key violation (`23503`) runs the batch again the same way and reports a lead that fails alone as `linked_conversations`. Before the locks, that fallback caught a send claim or a conversation that committed between the check and the delete; under the locks it is the last guard. The advisory keys use the lowercase id, so an id a request sends in uppercase shares the lock of the reply stop, the restore and the conversion. LinkedIn `claimNext` ends enrollments with a plain `UPDATE` (`endEnrollmentsTx`) and can meet the delete in a lock cycle; the delete's 300 ms wait makes it give way and retry. `src/composition/person-lifecycle.ts` wires the ports (`leadDeleteDeps`). Every batch runs the same statements whatever its size.

- The lead page states the outcome before the click with the same rules (`checkLeadDelete`).

## Email outreach

Code: `src/contexts/outreach`, the email engine under `email/`. `outreach/domain` holds working hours, send policy and rendering; `email/domain` holds threading, bounce checks and unsubscribe tokens. `sendNextEmail` and `reconcileUncertainSends` live in `email/application/send-next-email.ts`, the ports in `email/application/ports.ts`, and the claim in `email/infrastructure/drizzle-outreach-store.ts`.

### Send engine

- **One send per mailbox per claim.** `claimNext` locks the mailbox row (`FOR UPDATE SKIP LOCKED`), checks status, gap (`next_send_at`), working hours and the daily limit, picks the next due enrollment (`FOR UPDATE OF e SKIP LOCKED`), inserts the `sends` row and places the next gap, all in one transaction. The insert is the claim: `(enrollment_id, step_number)` is unique, and the same upsert re-claims a `failed` row as the next attempt. No claim query compares the attempt number: a claim picks only live enrollments, and the engine ends the enrollment at the cap (see Attempt cap). A worker that loses a lead to another worker tries the next one.
- **Daily limit.** A count of today's `sends` rows of `kind = 'campaign'` with status `sending`, `sent` or `unknown`, from the start of the local day in the mailbox's working-hours zone. Definite failures and test sends use no quota.
- **Order.** Follow-ups (`active`) before new leads (`pending`), then the oldest due first. An enrollment is pinned to a mailbox only in `markSent`, so a failed first step can retry on any mailbox.
- **Defaults.** Working hours are Monday to Friday 09:00 to 18:00 in the organization's zone (`channel_settings.general.timeZone`, UTC when unset). A mailbox with no saved hours sends by that default. The gap is 18 to 24 minutes, set per organization in `channel_settings.email.sendGapMinutes` (whole minutes, 1 to 240).
- **Checks after the claim.** `checkBlockers` runs right before the provider call: the enrollment must still be `pending` or `active` (`enrollment_stopped`), the campaign `active`, the address off `suppression_list`, the person not do not contact. Every block gives the attempt back, because nothing reached the provider. A paused campaign leaves the enrollment as it was; a stopped enrollment keeps the status that stopped it, so a lead a person removed and then restored sends the same step on the next tick; suppression and do not contact end the enrollment. On LinkedIn the suppression check asks `isLinkedinBlockedBySuppression`, so a `bounced` address sends on.
- **Attempt cap.** `MAX_SEND_ATTEMPTS` (`outreach/domain/send-policy.ts`, 3) holds for both channels. `sends.attempt` counts the claims that set out to call the provider: a check that stops a claim before the call (paused campaign, stopped enrollment, suppression, a LinkedIn limit or release, already connected) gives the attempt back. A claim that a crash or a deploy stopped before it rendered still counts. Nothing records how many claims in a row broke at the same spot, so the cap is what keeps a crash that repeats on one lead from looping; the reconciler settles such a send with "The send stopped before it reached the provider.", and that becomes the stop reason when it was the last attempt. After a definite failure, an interruption, or a reconciler or a person proving a send absent, `scheduleRetry` (`outreach/infrastructure/send-claim-sql.ts`) ends the enrollment `failed` at the cap, else sets the next due time. That is the one comparison with the cap; the claim queries, the upsert and the sends trigger hold none. A reconciler or a person settles a send only on the attempt it read (`readAttempt`) and passes the attempt the update matched to `scheduleRetry`, so a stale result on a later claim of the same step changes nothing. One exception goes past the cap on purpose: when a person removes a lead while its last attempt is in flight or unknown and later restores it, the restore counts as a request to try again, and the lead gets one more attempt per restore. Before, such a lead sat silent forever. `src/architecture/domain-literals.test.ts` rejects a literal attempt comparison and a written-out set of send statuses.
- **Empty subject.** `sendNextEmail` fails the lead with `send_failed: Subject is empty for this lead` before anything is stored or sent.
- **Status guards.** Every store write that ends a send or moves an enrollment filters on the previous status, so a reply, unsubscribe or bounce that lands between claim and send is never overwritten. The provider call cannot be undone: a stop that lands after `checkBlockers` still sends one mail.

### Outcomes and reconciliation

| Provider answer | Send status | What follows |
|---|---|---|
| Accepted | `sent` | Enrollment advances |
| Refused, about this message (`definite`, scope `message`) | `failed` | Retry after 15, then 30 minutes; the third failure fails the enrollment |
| Refused, this address can never receive it (scope `recipient`) | `failed` | The enrollment fails at once |
| Refused, the mailbox cannot send (scope `account`) | `failed`, attempt given back | The mailbox goes `failed`, which starts the takeover clock. The hourly `email.mailbox-recheck` or Recheck brings it back, and the lead sends the same step |
| Refused, the provider is down or limiting us (scope `provider`) | `failed`, attempt given back | The mailbox waits 30 minutes (`PROVIDER_HOLD_MINUTES`). Its status stays |
| Anything else (`unknown`) | `unknown` | Never retried on a guess |

- A reconciler that cannot settle a send moves it behind the rest (`sends.next_check_at`, 30 minutes on, or the end of the grace period), so stuck sends never hold up newer ones. A person settles either channel under Unconfirmed sends on the campaign page.
- A failed lead comes back with Retry, through the restore rules. The attempt cap still ends the next failure.
- We set our own `Message-ID` and an `X-MiaSDR-Send-Id` header before sending. Gmail replaces `Message-ID`, so `findSent` scans sent mail since the claim and matches the custom header.
- `findSent(mailbox, rfcMessageId, since, hint?)` returns `found`, `absent` or `inconclusive`. The query is `in:sent [to:<address>] after:<claim minus 1 hour>` with `includeSpamTrash=true`. `absent` needs a complete listing, no page cap hit, and a claim at least 10 minutes old (`FIND_SENT_INDEX_LAG_MS`). A claim older than 30 days (`FIND_SENT_HORIZON_MS`) is `inconclusive`.
- `reconcileUncertainSends` looks up `unknown` sends older than 10 minutes. Found: `sent` and the sequence advances. Absent after 30 minutes: retryable. `inconclusive` and API errors leave the send `unknown` (job detail `reconcile_inconclusive`).

### Unconfirmed sends

The campaign page lists email sends still `unknown` after 30 minutes (`UNCONFIRMED_AFTER_MINUTES`); the campaigns list shows an "N unconfirmed" count. `POST /api/campaigns/[id]/sends/[sendId]/resolve` with `{ outcome, checkedSentFolder? }` settles one (owner or admin, `withAdmin`).

- `delivered` marks the send `sent` and advances the enrollment through `advanceEnrollment`.
- `not_delivered` needs `checkedSentFolder: true` (422 otherwise), marks the send `failed` and schedules the retry, so the step goes out again. The attempt cap still applies.
- `resolveUnknownEmailSend` takes the row lock and checks `status = 'unknown'`; a send that already left `unknown` answers 409.

### Mailboxes and takeover

- Connecting, editing, testing, disabling and removing a mailbox needs owner or admin. Connecting calls `verify` through the provider before it writes a row: a refusal answers 422 with the reason and stores nothing, so an address that cannot send holds no place against the organization that can. On a stored mailbox, a recheck records `connected` or `failed` with a reason.
- A mailbox with leads still in a sequence cannot be removed (disable it instead). A mailbox that is the only assigned sender of a campaign that is not completed cannot be removed either. Sending history blocks removal through the `sends` foreign keys.
- **Takeover.** A follow-up stays on the mailbox that sent step 1, so it threads in the same Gmail conversation. When that mailbox is not `connected` (or gone) for longer than `takeoverAfterHours` (`channel_settings.email`, default 24, whole hours 1 to 168), another connected mailbox of the campaign's sender list may claim the follow-up. A connected mailbox that is out of hours, throttled or at its limit never loses its leads.
- `mailboxes.unavailable_since` starts the clock when the status leaves `connected`. A person's check or a send that succeeds clears it. The hourly check keeps it, because `verify` reads the Gmail profile and Gmail can answer that while it refuses every send; a mailbox that keeps failing still reaches takeover. `sends.taken_over_from_mailbox_id` records the source mailbox.
- A taken-over follow-up starts a new thread: `buildClaim` drops the Message-ID and thread id of earlier sends from another mailbox and keeps the subject.

### Gmail adapter and inbound sync

- **Auth.** Service account with domain-wide delegation, JWT signed with `node:crypto`. Key in `GOOGLE_SERVICE_ACCOUNT_JSON` or `GOOGLE_SERVICE_ACCOUNT_FILE`. Scopes: `gmail.send`, `gmail.readonly`, `gmail.modify`. `MAILBOX_PROVIDER` picks `gmail` or `fake` (in-memory, demos and tests). With neither, or with a missing or malformed key, `emailJobs()` registers no email job and the app still boots.
- **Jobs.** `email.inbox-sync` runs before `email.send`, so a reply stops follow-ups before they are claimed. `email.reconcile` and `email.mailbox-recheck` run between the two, and `email.reconcile-test` runs last.
- **Polling.** `email.inbox-sync` calls `history.list` from `mailboxes.gmail_history_cursor`, at most once a minute per mailbox. The first sync stores the cursor and ingests nothing. The cursor moves only after every message in the batch applied, and only if it still equals the value the sync started from. An expired cursor resets and writes the gap into `last_error`.
- **Order of handling.** Bounce, own message, auto-reply, ordinary message.
- **Dead letters.** A message that fails to apply 5 times (`MAX_MESSAGE_ATTEMPTS`) is skipped and stays `failed` in `inbound_events`. Owners and admins review it at `/settings/inbound-events` (`GET /api/inbound-events`, `POST .../[id]/retry`, `POST .../[id]/dismiss`). A Gmail retry fetches the message by id through `MailboxProvider.fetchMessages` on the next sync (up to 25 per mailbox); a LinkedIn retry hands the row back to `linkedin.replay-events`.

### Bounces

The From name and body are attacker controlled, so classification alone never suppresses an address. A hard bounce suppresses only when both hold:

1. This mailbox sent to the failed recipient: a `sends` row of the mailbox, status `sending`, `sent` or `unknown`, claimed within 90 days.
2. The notice ties to that send (`X-MiaSDR-Send-Id`, or `In-Reply-To`/`References` equal to the send's ids), or the sender is an authenticated delivery system. That means local part `mailer-daemon` or `postmaster` on a Google domain, our mailbox's domain or the recipient's domain, and the first `Authentication-Results` header (authserv-id on google.com) shows `dmarc=pass`, aligned `dkim=pass` or aligned `spf=pass`. Any non-pass DMARC rejects.

A failed check stores the message as an auto-reply, sets `possibleBounce: true` in `raw` when we mailed that address, and counts `unverified_bounce` in the job detail. A verified bounce adds the address to `suppression_list` (reason `bounced`), sets the person's pending and active email enrollments to `bounced`, and ends their follow-up runs.

**Bounce breaker.** A verified bounce also stamps `sends.bounced_at` on the send the notice names, or else on the mailbox's latest send to that address. The mark lives on the send because an enrollment that finished its last step stays `completed` when that step bounces. In the same transaction the campaign's rate is read: its email sends with status `sending`, `sent` or `unknown` claimed since `campaigns.sends_counted_from`, against those carrying the mark. At 5% or more with at least 20 sends (`BOUNCE_PAUSE_PERCENT`, `BOUNCE_PAUSE_MIN_SENDS`, no setting), the campaign pauses, `campaigns.bounce_pause` stores the count, `person_paused` goes true so only a person resumes, and an event `campaign.paused_for_bounces` goes on the bounced person. There is no campaign-only event row, because `events.person_id` is required. A start or resume moves `sends_counted_from` and clears `bounce_pause`, so a bounce that lands later for an earlier send does not count against the new window. The check runs only when a bounce lands: a campaign that reaches 20 sends with enough bounces already in hand pauses at its next bounce. Agents get `agent_resume_bounce_paused` and `agent_complete_bounce_paused`. There is no per-mailbox breaker.

### Unsubscribe and suppression

- One HMAC token (`UNSUBSCRIBE_SECRET`) binds organization and address. The body footer links to the page `/unsubscribe?token=`, which asks for a click because mail scanners follow links.
- `List-Unsubscribe: <APP_URL/api/outreach/unsubscribe?token=...>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` go on campaign mail, test mail and replies. The POST route is public, accepts only the form body `List-Unsubscribe=One-Click` or the page's JSON `{token}`, and answers 400 for anything else.
- `suppressEmail` writes `suppression_list` once per organization and address (a request to be left alone replaces a `bounced` reason, anything else keeps the row), ends what the trigger's row in `STOP_TABLE` lists for the address's owners in the same transaction (see "One owner for stop"). A bounce ends email enrollments and email runs, as `bounced`. An unsubscribe or a manual suppression ends enrollments and runs on every channel, as `suppressed`, because the person or a teammate wants contact stopped. A send, a test send and a reply draft check the list on email; which reasons also close LinkedIn is in "Reachability and do not contact".

### Sender postal address

`channel_settings.email.senderPostalAddress`, set under Settings, Mailboxes, Sending rules, goes into the footer of campaign email above the unsubscribe link. With `MAILBOX_PROVIDER=gmail`, a start or resume refuses without it, and the MCP launch preview lists the same problem. A saved address can change but cannot go back to blank, so a running campaign keeps it. The fake provider sends nothing, so a demo starts without an address and with no seeded value that could later reach real mail. Test sends and replies carry no address.

### Sender DNS check

Settings, Mailboxes reads TXT records through `node:dns` for each domain among the organization's mailboxes: SPF on the domain, DKIM on `google._domainkey` and DMARC on `_dmarc`. `ENODATA` and `ENOTFOUND` mean DNS answered, so the record is Missing. Any other failure shows Could not check, because it says nothing about the record. The check runs in its own Suspense boundary with a 2 second timeout per lookup, stores nothing and blocks nothing. `docs/guides/sender-dns.md` has the Google Workspace records.

### Test send

`POST /api/mailboxes/[id]/send-test` (owner or admin) writes a `sends` row with `kind = 'test'` and no enrollment.

- The claim takes the mailbox row lock, checks `connected`, the domain policy and the recipient (suppression, do not contact), and enforces 3 test sends per mailbox per 60 minutes, any status. A test send still `sending` and under 2 minutes old blocks a second one.
- Test sends ignore working hours, the gap and the daily limit. Outcomes follow the campaign rules; `email.reconcile-test` settles `unknown` rows and never retries.
- The route answers 200 with `{ status: sent | failed | unknown | blocked | rate_limited, message }` and writes `audit_log` action `mailbox.test_sent`.

### Mailbox domain allow-list

Domain-wide delegation lets `verify()` succeed for any Workspace address. `MAILBOX_ALLOWED_DOMAINS` (comma list) limits which addresses connect and send. With it unset, any address connects. The send path enforces the same rule: a mailbox outside the list sends nothing and counts as `blocked_by_domain_policy` in the `email.send` detail. Connect rejects with 422; retest and re-enable mark the mailbox `failed` with the reason.

### PAUSE_OUTBOUND

`isOutboundPaused()` (`src/shared/outbound-pause.ts`) reads `process.env` on every call. A value `flag()` cannot read counts as paused, and the server logs a warning at start. While paused, `sendNextEmail`, `runNextLinkedInAction` and the `email.send` and `linkedin.run` jobs claim nothing, and a test send answers 409. Inbox sync, reconcile, webhook replay, LinkedIn sync and search, drafts and AI jobs keep running, so a reply still stops its sequence. Replies a person approves in the Inbox still send; an agent's reply is refused (`agent_send_paused`). Every page of the app shows a banner.

## LinkedIn outreach

Code: `src/contexts/outreach/linkedin`. `domain/linkedin.ts` holds step rules, limits and pacing. `application/send-next-linkedin.ts` runs one action, `application/linkedin-inbound.ts` handles webhooks. `infrastructure/vendors/unipile/` is the adapter: `unipile-gateway.ts` behind the `LinkedInGateway` port, `unipile-vendor.ts` behind the `LinkedInVendor` port (credentials, sentences, webhook setup, connect callback), and `unipile-webhook.ts` with the payload parser and event keys. `infrastructure/vendors/edges/` is the second adapter, with `edges-inbound.ts` for the inbox it reads by polling. `src/architecture/linkedin-vendor-boundary.test.ts` keeps the vendors out of `application/` and `domain/`. `LINKEDIN_PROVIDER=fake` swaps in `FakeLinkedInGateway` (one demo account, 45 made-up search results).

### LinkedIn vendors

- **A vendor per account, one per organization.** `linkedin_accounts.provider` is set when the row is created and never changes. `forAccount` hands an account only the vendor that holds it, so an unsettled send is never looked for at a vendor that does not hold it, which would read as not found and resend. An organization connects one vendor at a time, and a profile on another vendor is refused.
- **Reading instead of webhooks.** For a vendor with no message webhook, `linkedin.poll-inbound` runs before `linkedin.run`, on its own share of the tick, because all jobs share one deadline. It reads in steps of one call, records each step's deliveries in the same ledger as a webhook's, and then moves the cursor. Up to 15 minutes can pass before a stop request is read, a limit accepted on 2026-11-04. A claim refuses such an account when no read finished in that time. A read claims its account through `inbound_lease_until`, as every job claims its work, and a failed read leaves the lease set for 3 minutes or as long as the vendor says, so one account that hangs does not hold the front of the queue for every other organization.
- **gtm-api reads its store.** A webhook could only announce what gtm-api has stored, so it would not beat a daily sync or a closed window. A read measures that store through `linkedin-account-sync-runs`: it fails when the inbox last synced over 25 hours ago or a run waits on `limit:` or `browser:`, which closes the claim gate, and its cursor follows the runs' start, so a message stored late stays ahead of it. The meaning of `created_at` on a message row is not documented, and this does not rely on it.
- **gtm-api sends.** Sends go by `ln_id` alone and the parser emits no chat: a `client_reference` belongs to the place it was sent to, and a chat learned between two attempts would be another place. This also keeps a group thread from becoming a person's chat. A campaign message passes `stop_if_replied_after`, the earliest counted send's claim time or else the acceptance, and a `replied` refusal goes through `stopContactTx` with no message, so email and other campaigns stop then. The read files the message later. An agent's draft passes the time it was last written; a person's reply passes nothing, because a same-draft retry would be refused forever.
- **gtm-api limits.** `LinkedInGatewayError.limits` says what a limit stops. An invitation or lookup budget sets `invites_paused_until`, since warm-up hits it routinely and pausing the account would also stop inbox replies. A search budget holds that search alone. A refusal about one person's thread (`concurrent_send_in_flight`, `reply_check_unavailable`) moves that lead's `next_send_at` and gives its attempt back: pausing the account for it would leave the same lead at the front of the queue, with nothing to end the loop if the answer never changes. Smart limits stay on: turning them off drops gtm-api's warm-up protection. Nothing here writes gtm-api's settings; `update-sync-config` replaces the config wholesale and would race edits made there.
- **Vendors that answer later.** Linked API runs each action as a workflow that takes from seconds to many minutes, longer than a tick, and has no idempotency key. So a gateway call may answer `{ operation }`. `linkedin_open_operations` holds only what is open, and goes when it settles, so a send keeps its one status: `sending` already counts against limits and blocks a reclaim. A row needs its own table because its account id, kind and time must outlive a paused search, a removed lead or a reconnect. Replies keep theirs on `send_attempts`, which conversations owns.
- **A failed read is not a refusal.** A throw from `operations.progress` or `cancel` says nothing about the action, so only a finished read or a confirmed cancel gives anything back. Reading a 429 as a refusal would send a message twice. `linkedin.settle-operations` closes a row before it writes the outcome, so a crash between the two leaves the subject to reconciling, which never sends on a guess.
- **One open action per account.** The vendor runs one at a time anyway, so a second would wait in its queue, past where a stop can reach it. The claim gates hold it at one. A person's reply is not gated, because a person is waiting.
- **After the time limit.** An invitation counts an attempt and retries, because LinkedIn answers a repeat as `alreadyPending`. A message goes `unknown` for a person, because nothing can rule out that it went out. A lookup counts a failure. A search counts a failure and stays charged, because the account did read.
- **A Linked API search reads once.** It has no cursor, so reading on would mean reading from the top again, and the allowance would either lie or never let a search above it finish. It asks for what the search wants within the day's allowance, reserves that at submit, and ends with a note. Under 10 left, it waits until an account has room.
- **A lookup's fallback goes back through a claim.** Settling it directly would pass the outbound pause, working hours and the other gates, so settle stores `resolve_next_api`.
- **Replies during a reconnect.** Monitoring captures only later events, and a reconnect brings a new account id. So the sync sets `inbox_gap_until` and clears `inbound_read_at`, and a claim reads a lead's thread before its next message when `reply_checked_at` is older. Only leads about to be messaged cost anything. An email step or another account's message can still go out before that look, an accepted limit.
- **Edges sync adds no accounts.** A workspace lists identities nobody connected through this app, so an account is added only when its connect link settles (`checkConnectLink`). Sync moves a known account back to connected only when the profile signed in is the account's own: a reconnect as someone else stays disconnected, and its link stays open for the right sign-in. So nothing here picks up an identity left behind, and because Edges refuses a second identity for the same profile, a link that ends without an account (cancelled, refused or expired) removes its identity, even one whose sign-in worked. The hourly sync ends expired links.

### Unipile gateway

- **Credentials.** DSN, API key and webhook secret are one JSON blob in `integration_credentials`, encrypted with `INTEGRATION_CREDENTIALS_KEY`. Managing them, syncing accounts and editing limits needs owner or admin.
- **DSN allow-list.** The DSN host must be `*.unipile.com` (optional port) or match `LINKEDIN_DSN_ALLOWED_HOSTS` (`host`, `host:port` or `*.domain`). IP literals, userinfo, paths and non-https schemes are refused. Loopback over http works only with `LINKEDIN_PROVIDER=fake` or an explicit `allowLoopback` option in tests; `NODE_ENV` does not enable it. The DSN is checked again before sync, webhook registration and every gateway call. Error text shown to a client is fixed text, never the upstream body.
- **Outcomes.** 5xx, network errors, timeouts and a 2xx body that is not JSON are `unknown`. Every other answer is `definite`. 429 and 422 `cannot_resend_yet` (and similar limit types) are `rate_limited`: the account pauses for 24 hours (`limit_reached_until`) and the attempt goes back. 401 is `auth` and disconnects the account. A 401 or 403 of type `insufficient_privileges` keeps the account connected. `already_connected` skips the invitation and gives the attempt back: the acceptance moves the enrollment past step 1, so no claim picks that send again. `already_invited_recently` counts it as sent.
- **Account sync.** `linkedin.sync-accounts` runs per credentialed organization once per UTC hour (slot `linkedin-sync` / `YYYY-MM-DDTHH`). `provider_account_id` is unique across organizations; an account id held by another organization is skipped. `lastSyncAt` and `lastSyncError` sit in the integration row's `config`.

### Hosted auth

`POST /api/linkedin/accounts/hosted-auth` (owner or admin) creates a Unipile hosted-auth link to connect or reconnect a profile.

- Each link is a row in `linkedin_connect_links`. The notify URL (`/api/webhooks/unipile-account`) carries the link id and a random secret; the row keeps only its SHA-256. A wrong id, secret or echoed `name` answers 401.
- A link expires after 15 minutes (callbacks accepted for 30), completes once, and an organization holds at most 5 pending links. A sync failure answers 502 and keeps the link pending so Unipile retries.
- Redirect URLs come from `APP_URL` only.

### Step state machine

- Step 1 is the invitation (optional note); later steps are messages. A campaign has at most 6 steps, waits of 0 to 60 days, the first wait 0 and message waits at least 1 day.
- The rendered note must fit 300 characters (`INVITE_NOTE_MAX`, counted with `String.length`); a longer note fails the lead. `inviteNoteLength` counts the same way with each spin group's longest option, so the preview flags every note the engine would fail.
- Enrollments move `pending` to `active` with `connection_state` `none`, `request_sent`, `connected`. Acceptance (`new_relation`, or our own note echoed in a new chat) schedules step 2 after its wait, and each later step after the previous one. A reply sets `replied`. An invitation not accepted in 30 days ends `completed` with `invite_not_accepted`.
- A lead is pinned to the account that resolved its profile, because provider ids and chats belong to one account.
- **Reconciliation.** `rfc_message_id = li:<send id>` marks that a call may have started. `linkedin.reconcile` checks an unresolved invitation older than 10 minutes in the sent list, then by network distance; an unresolved message by text in its chat. Missing after 30 minutes is retryable.

### Limits and pacing

One claim locks the account row and does one action: a due message, one invitation, or one profile lookup. `next_allowed_run_at` holds the gap.

| Rule | Default | Where |
|---|---|---|
| Invitations per day | account `daily_invite_limit` (1 to 100), else 30 premium or 5 free | `linkedin_accounts`, `channel_settings.linkedin` |
| Invitations per week | 100 (1 to 200) | `channel_settings.linkedin.invitesPerWeek` |
| Messages per day | 50 (1 to 200) | `linkedin_accounts.daily_message_limit` |
| Gap after invitation, message, lookup | 10 to 20, 2 to 6, 1 to 3 minutes | `channel_settings.linkedin` |
| Gap between typed replies | 8 seconds (0 to 600) | `channel_settings.linkedin.replyGapSeconds` |

Invitation counts are windows over `sends`, so nothing needs a daily reset. The message cap counts sequence messages from `sends` plus replies from `send_attempts` per UTC day. The limits editor warns above 30 invitations (premium), 10 (free) and 100 messages.

### Webhooks and idempotency

- `POST /api/webhooks/unipile?org=<organization id>` with header `x-unipile-secret`, compared in constant time (401 otherwise).
- Every delivery writes an `inbound_events` row first, keyed `unipile:message_received:v2:<org>:<account>:<message id>` or `unipile:new_relation:v2:<org>:<account>:<member>`. The organization is in the key because `inbound_events` is unique on (provider, key) across tenants. Replay reads the stored payload, so v1 rows still replay.
- An account keeps the ids a reconnect replaced in `former_provider_account_ids`, so a late or replayed delivery still reaches it. The account holding the id now wins over one that used to, and the lookup stays inside the organization.
- Processing runs synchronously. A failure is logged on the row and answered 200; `linkedin.replay-events` retries with backoff from 5 seconds doubling to 15 minutes, 8 attempts.
- Connect registers both hooks and stores the result in `integration_accounts.config.webhooks`; disconnect removes them at Unipile. A local or private `APP_URL` skips both. `POST /api/linkedin/webhooks/setup` (owner or admin, `no-store`) reveals the secret for manual setup and writes `integration.secret_viewed` first.

### Sales Navigator ids

`domain/linkedin-identity.ts` parses a public slug or a member id (`A(Co|Cw|E)...`, a bare token from 20 characters). Enrollment accepts a slug, a member URL or `raw.linkedin_member_id`. The resolve calls `getProfile` without `linkedin_api` first and retries once with it only after a definite refusal on a Sales Navigator or Recruiter reference; `insufficient_privileges` on that retry fails the lookup and keeps the account connected. A slug written back that collides with another lead fails the enrollment and changes neither person.

### Search queue and batches

Code: `domain/linkedin-search.ts`, `application/linkedin-search.ts`, `run-linkedin-search.ts`, `linkedin-search-batch.ts`. Job `linkedin.search`. Page `/leads/searches`.

- **URL.** Only `linkedin.com/search/results/people` and `linkedin.com/sales/search/people`, forced to `https://www.linkedin.com`, tracking parameters dropped. 1 to 2500 results, default 100.
- **Status.** `queued`, `running`, `paused`, `paused_limit`, `completed`, `failed`, `cancelled`. Pause works from queued, running and `paused_limit`; resume from paused, `paused_limit` and failed; cancel from every open state.
- **Claim.** One transaction locks a due search and one account and writes two 120-second leases and a fresh `claim_token`. Every write that ends the claim checks the token and the lease time (`heldSince`). A read a vendor still runs keeps both through a resume, so it settles under the claim that started it. The search gap (3 to 7 seconds, `searchGapSeconds`) sits in `next_page_at` and the account lease. A search with a cursor stays on its account; otherwise it takes the connected account with the most allowance left.
- **Allowance.** `searchLeadsPerDay` (default 400, 10 to 2500) per account and UTC day in `search_leads_today` with `search_day`. With every account spent the search turns `paused_limit` and resumes the next UTC day.
- **Outcomes.** `rate_limited` pauses the account for 24 hours and moves the search on; `auth` disconnects the account. An unknown outcome retries the same cursor with backoff from 1 minute; the fifth in a row fails the search.
- **One page, one transaction.** Leads, enrollments, result rows and counters for a page commit together after the store confirms the claim. A crash re-reads the same cursor and adds nothing twice. Lock order: search row, then the per-organization import lock.
- **Leads.** `importFoundPeople` matches by slug or member id. A matched lead only gets empty names and title filled. A target campaign enrolls found people in the same step.
- **Batches.** Upload CSV or XLSX (at most 500 rows and 1 MB, refused whole). Rows dedupe by `searchUrlKey`, skip URLs already queued in the organization, and keep a report of refused rows. A batch can restrict accounts (`account_ids`) and holds at most 1000 searches. "Rerun failed" moves `failed` searches to `queued` and keeps cursor and results. Deleting searches, results or a batch needs owner, admin or the uploader, answers 409 while a search is `running`, and leaves imported leads alone.

### LinkedIn account owners

`linkedin_accounts.owner_user_id` names the member whose LinkedIn an account is. A connection through a link (`CREATION_SUCCESS`) sets it to the link's creator when it is empty; a reconnect and a synced account leave it as it is. An admin changes it under Settings, LinkedIn (`linkedin.owner_changed`), and removing the member clears it. An agent's LinkedIn search uses only accounts its token's person owns and accounts with no owner.

## Campaigns

Code: `outreach/application/campaign-management.ts` (email), `linkedin-campaigns.ts` (LinkedIn), `enrollment-admin.ts`, `enrollment-restore.ts`. Any member can create, run and fill campaigns. An agent prepares campaigns with `draft_campaign`, removes leads with its `remove_lead` action, which a person can restore, and starts or fills running ones only under "Agent campaigns".

### Lifecycle

| From | To |
|---|---|
| `draft` | `active` |
| `active` | `paused`, `completed` |
| `paused` | `active`, `completed` |

- **Start** needs valid steps, no `[[placeholder]]` left from the starter template, every assigned sender connected, and at least one connected mailbox or account. The first email launch renders step 1 for up to 20 live enrollments and refuses only when every sampled subject comes out empty; otherwise it returns `emptySubjectLeads` and `sampled`.
- **Steps** change only while the campaign is `draft` or `paused`, and never shrink below the furthest step a lead reached. Email: up to 10 steps, first wait 0 days, follow-ups 1 to 60.
- **Delete** works on a draft only. **Archive** sets `campaigns.archived_at` on a `completed` campaign, checked in the same UPDATE. An archived campaign refuses status changes (409). Lists hide archived campaigns unless `?archived=only|all`.
- Campaign writes and sender replacement commit in one transaction.

### Enroll, remove, restore

- **Enroll** by `{ personIds }` (1 to 500) or `{ query, limit, dryRun? }` (up to 5,000). Each requested id lands in one bucket of `PickedEnrollCounts`: added, not found, missing identity, removed earlier, duplicate, suppressed, do not contact, stop request or contact, first match in that order. An id of another organization counts as not found, so the answer never confirms it exists.
- **One rule.** `enrollBlockSql` (`outreach/infrastructure/enrollment-eligibility.ts`) is the one predicate, and `ENROLL_BLOCK_REASONS` (`outreach/domain/enrollment-eligibility.ts`) the one table of buckets and wording. Enroll by search, enroll by ids, both channels, `dryRun`, the MCP `add_leads` action, the Tables handoff and the LinkedIn search sink read them, so a preview and its enroll answer the same counts. `dryRun` answers `added: 0` and `wouldAdd` on both forms. Three checks stay apart on purpose. Restore has its own refusals below, because a removed row is its subject and a genuine reply refuses it, but reads a suppression through the same `suppressionBlocksSql`. `checkBlockers` answers for a live enrollment at send time. `leadStatus` says where a lead stands and refuses nothing. The Tables handoff also keeps an address the channel may not reach from becoming a lead at all. Contacts can never enroll: `notContactSql` filters every candidate select, and triggers on `campaign_enrollments` raise `contact_cannot_be_enrolled` as the last guard. A completed campaign takes no leads.
- **Remove** (`DELETE .../enrollments/[enrollmentId]`, `POST .../enrollments/remove`, up to 500) sets `removed` with `stop_reason = 'removed'` on `pending` and `active` rows only; final rows count as `skippedFinal`. History and sends stay. A send already claimed drops at `checkBlockers`.
- **Restore** (`POST .../enrollments/restore`, up to 500) refuses: not removed, campaign completed or archived, a genuine reply, do not contact, an address suppressed for a reason that blocks the channel (a `bounced` address does not stop LinkedIn), a contact, live in another campaign on the same channel, no step left. A lead with progress comes back `active`, otherwise `pending`. Restore and the reply stop share `lockPersonOutreachTx`, a per-person advisory lock, so one sees the other's commit. Each restore writes an `enrollment.restored` event and an audit row.
- Enroll answers carry cross-campaign `notices` (other enrollments with a sent step or reply, leads skipped for `already_contacted_by_account`), at most 50 rows.

### Agent campaigns

Agents start, resume and fill campaigns through `outreach/application/agent-campaigns.ts`, which calls the same status change and enroll use cases a person's buttons call and adds these rules. Each refusal is a 409 with `details.code`.

- **Policy.** Starting, resuming and enrolling into an `active` campaign need `agentSendMode = replies_and_campaigns` and a send token (`agent_campaigns_off`), and refuse while sending is paused (`agent_send_paused`). Pausing, drafting and enrolling into a `draft` or `paused` campaign need no send policy.
- **Preview and token.** `preview_campaign_launch` reads one repeatable-read snapshot and answers what would stop the action, the effective senders (the campaign's list, or every account of the channel when it is empty) with their status, the waiting leads, step 1 rendered, today's remaining agent enrolls and a `launchToken`. The token hashes the purpose, channel, status, steps and effective senders; a start or resume token also carries the waiting leads, and a launch with more waiting leads than that is stale. `launch_campaign` and an active `add_leads` recompute it under the campaign lock and refuse a mismatch with `launch_token_stale`.
- **Resume.** An agent resumes only a campaign an agent paused. A person's pause sets `campaigns.person_paused`, and the agent's resume refuses with `agent_resume_person_paused`, so Pause campaigns agents started holds until a person resumes.
- **Preview and start agree.** The preview lists `campaignStartProblems` and `linkedInStartProblems`, the same checks the status change runs before a start, so "nothing stops it" means the start passes them.
- **Enroll limit.** Every agent enroll, in any status and either channel, counts against `agentEnrollCap` (200 a UTC day); a batch that would pass it is refused whole, dry runs included (`agent_enroll_cap`, `retryAfterSeconds` to midnight UTC).
- **Locks.** A launch locks the campaign `FOR UPDATE`, then takes `agent-send` shared; the status change runs in the same transaction. An enroll locks the campaign `FOR SHARE`, takes `agent-send` shared, then `agent-enroll:<organization id>` exclusive before it counts. A person's enroll takes no campaign lock: its insert's foreign key check waits for a start that holds the row.
- **Records.** `campaigns.started_via_token_id` names the agent's token on its start or resume, and a person's start clears it. `campaign_enrollments.enrolled_via_token_id` is written with each row an agent actor's enroll inserts; the limit counts them. The setup guide counts a campaign an agent started as started, since its mail goes out all the same.
- **Watching agents.** Settings > MCP shows owners and admins an Agent sends section (`read-models/agent-sends.ts`): the day's agent replies and enrolls against the limits, with a notice once one is reached, the latest agent replies, and the campaigns agents started. Pause campaigns agents started (`POST /api/settings/mcp/pause-agent-campaigns`, owner or admin) pauses every running one through the person's pause, then marks every campaign an agent paused as paused by a person, so no agent resumes it. An agent's unconfirmed send shows in Actions under Problems with the token's name.

### Agent spending

`composition/agent-enrichment.ts` joins `grid/enrichment/application/agent-enrichment.ts` and the daily limit. `requestRun` already took `dryRun`, `maxCostCents` and worst-case auto-run columns, so an agent's run is a person's run with these rules on top:

- **A real worst case.** The limit counts cents, so every step must have a price (`agent_price_unset`). Most provider prices default to 0, and a free-looking step would pass any limit. AI columns are refused because their estimate is always 0 and they spend on the organization's AI key (`agent_ai_column`). Auto-run columns the run sets off meet the same checks, with the strict estimate, so a dependent whose key is missing refuses here instead of being left out of the total and spending later.
- **`onlyEmpty` always, `fresh` never.** The input schema is strict, so an agent cannot ask to pay again for a filled cell.
- **Reservation holds.** The worst case is reserved and not refunded after a run, even when cells miss. `requestRun` gets it as `maxCostCents`, so rows that changed since the plan refuse.
- **What it does not hold.** A provider that reports more than its price, a column a person adds mid-run, and cells queued before a limit dropped. The last is deliberate: stopping is what `stop_enrichment` is for.

An agent's LinkedIn search (`composition/agent-linkedin-search.ts`) reserves `maxResults` against `agentSearchLeadsPerDay` and has no campaign input: a search with a `campaignId` enrolls what it finds when a page lands, past the enroll limit and the launch token. It has no resume for the same reason, because a person's search may carry a campaign. The batch's `account_ids` holds the token's person's accounts and unowned ones, since an empty list means every connected account, another member's personal LinkedIn included. `created_via_token_id` marks what agents may cancel.

### Agent actions no one can undo

`composition/agent-irreversible.ts` runs a person's use case for completing a campaign and for deleting a lead, contact, deal or draft campaign. The rules on top:

- **Who.** `mcp:irreversible` needs `mcp:write` and belongs to owners and admins, whatever `memberWriteTokens` says. It stands apart from `mcp:send`: completing a campaign stops sending, and a stop should not depend on send rights. `agentIrreversiblePerDay` starts at 0; dropping it to 0 moves `agentIrreversibleEpoch` and retires the tokens made before.
- **Reservation before the use case.** `withAgentUsage` commits one short transaction under `agent-send` shared, then calls the use case. It cannot hold a transaction across the call: a use case opens its own, and a pool of one would wait on itself. A refusal gives the count back; another failure keeps it, because the action may have run.
- **Protection under the use case's locks.** Deleting a person can erase a promise to leave them alone. Without an email the do not contact mark goes with them, and a stop request or a removal from a campaign goes in any case, so a later import treats them as new. `agentProtected` runs inside the delete, after its locks, only when the actor has `via`. A check before the use case would leave a gap. Its cost is that a person's own delete and an agent's can differ on the same contact; a person reads what it erases first.
- **Preview token.** `actionToken` catches a change since the preview and carries what the use case needs back (a contact's counts, a deal's version). It is not a guard against forgery; each rule runs again.
- **Records.** Each action leaves `via`: `person.deleted` and `campaign.deleted` in the audit log, `deal.deleted` in the person's history. A person's delete writes the same rows without `via`. A lead delete of several people writes one `person.deleted` row a batch, with `count` and `personIds`, because a delete by filter has no upper limit. A discarded draft stays as a row in `discarded`, with a `draft.discarded` event in the history.

Suppression and do not contact changes stay out of reach for agents, including through a delete. Companies, notes and tasks have no agent delete: agents have no id for the first two, and a task can be completed.

### Enrollment outcomes

A live enrollment (`pending`, `active`) ends in one outcome, and outcomes are final; only a restore moves `removed` back. `ENROLLMENT_FROM` in `outreach/domain/enrollment-status.ts` lists the allowed moves, and the writes keep to it:

- `endEnrollmentsTx` (`outreach/infrastructure/enrollment-end.ts`) writes every outcome. It filters on `ENROLLMENT_FROM[status]`, clears `next_send_at` and stamps `updated_at`, so a late writer leaves an outcome that landed first. `stopContactTx` reaches it through `haltEnrollmentsTx`, the one halt of every trigger, which locks the LinkedIn details rows and then the enrollment rows in id order and clears the LinkedIn resolve retry time of what it ends; nothing outside outreach writes `campaign_enrollments`.
- A send that advances an enrollment, or completes it with its last step, filters on `LIVE_ENROLLMENT_STATUSES`. A restore filters on `removed`.
- An `OutreachHalt` (`replied`, `bounced`, `unsubscribed`, `manual`, `do_not_contact`, `converted`) stops a person or an address on every campaign; `haltOutcome` gives its status, and the token is the stored `stop_reason`. `STOP_TABLE` names the halt and the run reason of each trigger.

### Senders

An agent changes a campaign's senders only while it is not `active` (`agent_sender_change_active`). Emptying the list takes `FOR KEY SHARE` on the campaign, so it waits for an agent's launch that holds the row, as an insert's foreign key check would.

`campaign_senders` holds the sender list. Create and PATCH take `senderIds`; each must belong to the organization and be connected (422). An empty list means every connected sender. Email: a lead pinned to a mailbox outside the list moves to a listed one at the next claim (new thread). LinkedIn: the list gates lookups, invitations and messages; leads already invited stay with their account, while uninvited pending leads lose their pin when their account leaves the list.

### Sequence

The campaign's Sequence is its outbound steps in `campaigns.steps`. Merge fields come from `buildVariables`: company raw, person raw, standard fields and aliases, custom columns, then per-enrollment `merge_fields`. An empty merge field takes one adjacent space with it. Preview and send read the same variable columns (`enrollment-variables.ts`) and report unresolved tokens (`empty` or `unknown`). A template reaches a field by its name in any case or by the same words (`fieldReader`), so `{{first_name}}` fills `firstName`. A token no lead of the organization holds a field for refuses a start or resume, for people and agents alike; a field that only some leads lack stays a warning, since an empty field renders cleanly. Renaming or deleting a people column that a running campaign reads is refused until someone pauses that campaign, since its steps cannot change while it runs. Archiving stays allowed, because a send still reads an archived column.

### Follow-ups after a reply

A campaign setting with two modes, stored as state on a campaign-owned row in `follow_up_flows` (`campaign_id`, one per campaign). The code calls it `after-reply`.

| Mode | Stored as |
|---|---|
| Off, hand to the Inbox (`handoff`, default) | no row, or status `archived` |
| AI drafts, you approve (`ai_drafts`) | status `active` with a published version |

- **Flow.** Step 1, "Reply to their answer", has delay 0 and adopts the reply draft the AI pick already queued. Later steps have a delay in days, a Goal, optional starting text and knowledge tags. The job (`conversations.follow-ups`) only writes drafts; `approveAndSendDraft` sends each one when a person approves it or an agent sends it under "Agent sends".
- **Save publishes.** Published versions are frozen by trigger. A run keeps the version it started on. Switching to handoff asks first and ends runs in progress with reason `after_reply_off`; the steps stay.
- **LinkedIn** campaigns are locked to handoff.
- **Start rule.** A run starts for a reply whose owning campaign is the one that most recently emailed the person: a `sends` row of `kind = 'campaign'`, channel `email`, status `sent`, latest `sent_at` no later than the reply. That campaign must be email, regular, not archived, `active` or `completed`, and in `ai_drafts` mode. Its mode decides, even when an older campaign has a flow. The reply must carry an applied pick (auto-applied, accepted or overridden at the current context version) whose Follow-ups rule is Keep going. The rule comes from the rules the pick stored (`reply_type_picks.rules`), so an edit of the type after the pick does not start or skip a run for that reply; a change off the thread bumps the version past every pick, and the rule of the type the person chose decides. The group and the key play no part: `startBlockedReason` and the engine's start query read the same columns (`startFollowUpsSql`, `startReplyDraftSql`), and a blocked Restart names the type ("Not now is set to stop follow-ups."). It must arrive no earlier than 10 minutes (`NEW_REPLY_MARGIN_MINUTES`) before `follow_up_flows.after_reply_enabled_at`, the moment the flow last switched from off to on. Contacts, do not contact and suppressed people start nothing. A person's Restart skips the recency rule.
- **Reply draft rule and step 1.** A pick whose rules say Don't write a reply draft (`replyDraft: false`) with Follow-ups Keep going starts the run at step 2: step 1 writes no draft, and the later steps keep their delays. A flow with only step 1 starts no run for such a type. `startPosition` (`after-reply/domain/follow-ups.ts`) decides, as it does for a reply a person already answered by hand.
- **Paused campaign.** It starts no runs and holds draft creation for runs in progress. Completed and archived campaigns let runs continue.
- **Delays.** Whole days move by calendar days in the organization's zone and keep the wall-clock time across DST. The next step is due its delay after the previous message was sent, skipped or discarded.
- **Stop rules.** A reply, do not contact, unsubscribe, bounce, manual suppression, a closed conversation, conversion to contact, and a move into a reply type whose Follow-ups rule is Stop end the run as `interrupted` and retire its unsent drafts. Each writer does this in its own transaction: `stopContactTx` for everything that stops contact, and `conversations/after-reply/infrastructure/follow-up-stop.ts` (`endRunTx`, `interruptConversationRunsTx`) for a closed conversation and a reply type. Outreach reaches `stopContactTx` through its `ContactStop` port, which `src/composition/inbox-filing.ts` wires; a sweep at the start of each tick is the safety net. A run whose conversation still carries the type it started on is spared, so an edit of that type's rule does not reach back into a run already going. The seed gives Out of office the Stop rule, so an out-of-office reply ends a running run. The campaign lists the stop types under "Stops for these reply types" (`getFollowUpStopTypes`). That read writes nothing: before the organization's default reply type set exists, it lists the stop types of `DEFAULT_REPLY_TYPES`, which the seed writes with the same rules.
- **Draft fate.** Sent: the step is `sent` and the next scheduled. Discarded: `skipped`. Stale without a stop reason: drafted again up to 3 times, then `failed`. A failed step waits for a person to retry or skip it.
- **Races.** `claimDue` takes one step with `FOR UPDATE SKIP LOCKED` and writes a fresh `claim_token`. The claim takes over a step drafting for longer than 10 minutes (`FOLLOW_UP_LEASE_MS`) while it has attempts left; the sweep before the claim fails one that used all 3. The sweep and the claim cover every organization, since one worker serves them all, and the sweep touches only steps whose lease ran out; a worker still on its last attempt then finds its step no longer drafting, and the fence shuts it out. `writeDraft`, `release`, `failAttempt` and `linkDraft` take the claim and act only while the step is drafting under that claim (`heldBy`, token and attempt count), so a worker whose lease ran out, or whose run a stop or a pause ended, writes and changes nothing. `writeDraft` locks the conversation and then the step row before it writes, so a takeover skips the step until the draft is in and then adopts it as an orphan. `linkDraft` locks the conversation, the run and then the step, the same order as `endRunTx`. `writeDraft` and `linkDraft` answer `stopped` for an ended run and `lost` for a paused run or a step another claim took, and `linkDraft` then retires the draft the worker wrote for the step unless another claim drafts the step and adopts it. The job counts these as `stopped_while_drafting` and `claim_lost`. `endRunTx` also retires drafts whose `request.followUpRunId` names the run, and a pause retires those no step links.
- **Status moves.** `RUN_TRANSITIONS` and `STEP_TRANSITIONS` (`after-reply/domain/follow-ups.ts`) list the allowed moves of a run and a step run. Every update that writes a status filters on the statuses it may move from (`runMayBecome`, `stepMayBecome`, or a narrower check such as `heldStep`), so a late or concurrent writer changes nothing; `status-guards.test.ts` holds the rule. The claim's lease takeover moves a step from `drafting` to `drafting`, the one move outside the table, and `advanceRunTx` gives the next step a new due time whether it is `scheduled` or `failed`. When that write finds the step moved, `advanceRunTx` throws `StepMovedError` and the whole transaction rolls back, the handled step's own write included: a skip answers 409 `follow_ups_changed` and asks the person to reload, and the settle leaves the row for the next tick (`settle_deferred` in the tick report).
- **Per-conversation controls** on the Inbox thread: `POST /api/conversations/[id]/after-reply` with `pause`, `resume`, `skip`, `cancel` or `restart`. Restart answers 409 with the reason the server computed when it cannot run.

## Brain

Brain (`/brain`, `src/contexts/brain`) holds what an organization knows about itself and its market. It sits in the sidebar, and every member reads and changes it, unlike the organization settings above. The tables keep the older name `knowledge_documents`.

- **One item, one thing.** One product, one plan, one competitor. A kind's fields come from `BRAIN_FIELDS` (`domain/brain-fields.ts`). Kinds: `company_profile`, `product`, `price_book`, `icp`, `competitor`, `case_study`, `testimonial`, `objection_handling`, `qualification`.
- **Withmia.** This product conforms to Brain in Withmia, the Additor sales product it feeds. Kind values, field keys, value types and limits match its field registry, so `structured_data` carries over as it is. The list holds a part of each kind's fields, and MiaSDR keeps its own copy: the repositories share no code. A later export translates the rest (`status`, `source`, the workspace) outside the domain.
- **Versions.** A change to the fields inserts a version with `structured_data` and `content`, the text a prompt reads ("Label: value" per line). A draft's stored request names the version it used. Comparing fields ignores key order, since `jsonb` reorders keys, and does not check today's rules, so an item stored under older limits still takes a valid edit. Title, description, tags and the flags live on the item and take no version.
- **Revisions.** Every member can edit, and a form sends all the fields, so an edit of the fields sends the `revision` it started from and a stale one answers 409 `stale_version`. Every change raises `revision`. A save that changes nothing writes nothing: no revision, no `updated_at`, no audit row.
- **Rules.** `domain/brain-item.ts` holds them, and the store only locks and saves: `update` passes the locked item to `reviseBrainItem`. A kind with a name field takes its title from that field. An item keeps its kind. Fields replace all earlier fields.
- **One company profile.** An organization has one active `company_profile`. No single item can keep that, so the unique index `knowledge_company_profile_uq` does, and a second one or a restore beside one answers 409.
- **Documents from before the kinds.** They have no `structured_data`. Their text stays in prompts, under `unsorted` when no kind fits. A person sorts them from Needs sorting: choosing a kind and filling its fields adds a version, and the pasted text stays as the earlier one. A person can ask Mia to suggest the sort (see "Mia"). Nothing saves one automatically, because a model could change a price while splitting, so a number the document's sentence does not hold needs a person's tick or edit. No one can create `unsorted`.
- **Audit.** Every member can change what AI drafts draw on, so each create, edit, archive and restore writes an `audit_log` row in the same transaction. The row names what changed, the old and new title and a changed Always include.
- **No delete.** Drafts name versions, so an item is archived. Archived items leave prompts.
- **Tags and Always include.** They are settings of how prompts choose items, kept on the item for simplicity. They do not carry over to Withmia.

## Mia

Mia (`src/contexts/mia`, `/api/mia`) is the AI a person gives a job inside the app. It fills Brain: a person gives a website, some text or a document from Needs sorting, and Mia offers Suggestions to review. It also checks how leads fit the ICP, and answers a person's questions in a chat that only reads. Agents connected over MCP are a separate thing. Brain gaps are planned next.

- **What a run can reach.** Replies and web pages can hold instructions aimed at a model, and no prompt stops that for certain. So one run never holds text from outside, data from inside and a way out together. `MIA_RUN_TOOLS` lists the tools of each capability and `src/architecture/mia-tools.test.ts` pins it. A run that reads the web sees no Brain item: the server matches a suggestion to an existing item, and the tool's answer does not say whether it found one. A run that reads a document has no network.
- **Pages.** `fetch_page` opens the address a person gave and links parsed out of pages it read, on the same host or the same with or without `www.`. A model cannot write an address, so it cannot carry data out in a query string. A subdomain counts as another site, since strangers share hosts like `vercel.app`. `parsePageUrl` refuses IP addresses, other ports and passwords in the URL. `safeRequestBytes` (`src/platform/safe-http`) resolves once, refuses private addresses and connects to the checked address, so each redirect hop gets the same checks. It reads text and HTML only, up to 1 MiB and then 12,000 characters per page, and it drops scripts and hidden elements, 6 pages per run. A site that draws itself with scripts has nothing to read, so the form offers pasted text.
- **Suggestions.** Each value carries the sentence it came from and its source. A sentence the source does not hold is refused and the reason goes back to the model. A number, address or currency the sentence does not contain stays, marked `unverified`, and saving it answers 409 `mia_unconfirmed` until a person ticks or changes it. A real sentence can sit beside a wrong number, which reply drafts would then state as fact. A suggestion names only what it changes plus the kind's required fields, since checking it against the item would tell the run that the item exists. The form shows each field beside what the item holds now.
- **Saving.** Accepting locks the suggestion and saves through `addBrainItem` or `changeBrainItem` in one transaction (`brainStoreIn`), with the person as the actor, so the rules, versions and audit row are a person's own. Two people cannot both accept one, and a failed save leaves it open. A change sends the revision the person compared with, so an edit made after the form opened answers `stale_version` and reopening shows the new values. `alwaysInclude` is not something Mia can set.
- **Running.** A run is a row in `mia_runs` that `mia.run` claims with a `claim_token`. Each step is one model call: the worker stores the conversation, the pages and any suggestions in one transaction with the claim checked, so a restart repeats no paid call and a retried step writes nothing twice. A step never starts with under 40 s of budget left, so the job cannot push a tick past its budget. Mia's kicks use their own lane (`kickJob(name, lane)`), so a model call does not hold up a Tables run. The tick is the way back after a restart, and with `EMBEDDED_SCHEDULER=false` the tick is the only way, so a job moves slowly there.
- **Models.** A run goes through the AI SDK (`ai/infrastructure/sdk-agent-model.ts`) on the organization's running connection, with the key and model Integrations holds. Reply drafts and classification stay on `LanguageModel`. Some models cannot be forced to call a tool, among them `claude-sonnet-5-5`, so a step of plain text gets one reminder. The run then ends and keeps what it found, or ends as `no_tool_call` when it found nothing. A model that takes no tools fails with the provider's reason, and the person picks another. `scripts/smoke/mia-agent.smoke.ts` checks a connection against a live model when its key is set.
- **Limits.** A run takes 10 steps and 200,000 tokens. An organization has a daily token limit, 5,000,000 by default, that an owner or admin sets under Settings, Organization. Background runs stop at 80% of it, wait as `waiting_limit` and go on after midnight UTC, and a person can stop them. Fresh input, cache writes and output count, and cache reads do not. A provider reports cost only sometimes, so the limit counts tokens. A failed call is charged by a rough count of what was sent. These numbers are first guesses until real runs measure them.
- **Lead fit.** Check fit on Leads and on a lead page queues one `lead_fit` run per lead, up to 200 at a time under one `batch_id`. A check makes one call with no tools through `LanguageModel` (`mia/infrastructure/fit-assessor.ts`), since the reply holds outside text and the lead and its ICP are inside data. It reads only that person: name, title, custom fields, the company, the latest six messages at 2,000 characters each with machine mail left out, and the active ICP and qualification items. Email, phone and the unmapped import columns stay out. A request sets aside 10,000 tokens a lead, so the worker cuts what it sends until the prompt fits that less the answer's 3,000 (`fittedFitInputs`): our oldest messages go first, then the oldest replies down to one, then the profile, the company and each Brain item are cut, and last Brain items go from the end while one ICP stays. The passages are checked against what was sent. The count errs high: a Korean, Japanese or Chinese character counts as a token. The model lists criteria with a passage for each, and code keeps a result only when the passage is in the source it names, so a reply's words marked as the profile fall to unknown. Code then computes the verdict: a met disqualifier is `not_fit`; no backed criterion is `unknown`; every requirement met, one of them from the profile or the company, is `fit`; the rest is `partial`. A lead who writes that they fit moves a verdict only to `partial`. A title can still be the lead's own words, and the verdict is for a person to read: nothing on the lead changes, and no campaign, automation or MCP tool reads it. The Leads list filters by it for a person.
- **Fit storage.** `lead_fit_assessments` belongs to people and keeps the latest verdict per person, with what it read: a hash of the profile text, the newest reply and each ICP and qualification item's revision. `src/read-models/lead-fit.ts` compares them on each read and shows Check again when one changed. An edit to the email asks for nothing, since the email is not sent. A check starts only when today's tokens cover 10,000 per lead for the whole request, after what the organization's queued and running checks and jobs may still spend, and the error says how many would fit. Deleting a person deletes the verdict and the runs.
- **Chat.** Mia in the sidebar opens `/mia`, where a person asks about leads, contacts, companies, conversations and Brain. A chat holds replies and the organization's data together, so its tools only read: `MIA_CHAT_TOOLS` in `mia/domain/mia-chat.ts` lists them, and `src/architecture/mia-tools.test.ts` pins them. None sends, changes a record, suggests or opens the web, so an instruction in a reply can at worst bend an answer. Each tool result goes back in its own fence, and the phone number and imported raw columns never leave `mia/infrastructure/chat-reads.ts`. Earlier turns go back to the model as text only: what tools returned is neither stored nor sent again.
- **Links in answers.** The page renders a small Markdown subset as React elements (`mia/_components/chat-markdown.tsx`), with no HTML and no images. A link opens only when `isAppLink` matches it: `/leads/<id>`, `/crm/contacts/<id>`, `/crm/companies/<id>`, `/inbox/<id>`, `/brain` and `/brain/<id>`. Any other link shows as its text, since an outside address could carry what Mia read away in its query. The folded line under an answer lists what Mia read, with links the server built from ids, not from the model's text.
- **A turn.** `POST /api/mia/threads/[id]/messages` stores the question and an empty answer and takes the chat's turn in one transaction, then streams the answer as JSON lines. The answer runs to its end on the server when the browser leaves, and it is saved every 2 seconds, so a reload shows most of it and reads the rest every 2 seconds. A question carries the browser's id, so a second click sends nothing twice. A second question while one is answering is 409 `turn_running`; a turn that has not ended after 3 minutes is taken as dead and the next question takes its place, and its answer shows as interrupted. Stop marks the answer stopped and aborts its call in this process; the app runs as one process (`docs/deploy/self-host.md`), and an answer elsewhere still stops at its next save. Retry answers the last question again. A turn takes 6 steps, the last without tools, 60,000 tokens and 120 seconds. Each step's usage is added as it ends, so a Stop or a failure still counts the steps before it, and the step it cut off counts by estimate: the system text and the history in, what was written out. An answer cut at the 4,000-token output limit is stored as failed with a note, so the person sees it and can retry. A person asks up to 30 questions an hour, and a chat may use the whole daily limit, which background runs leave 20% of. The plan used the AI SDK's `useChat`; JSON lines and one reader (`mia/_lib/read-turn.ts`) do the same without a second SDK in the browser.
- **Whose chat.** A chat is its user's alone: another member, an admin included, gets 404. A member who leaves takes their chats with them, and the Mia jobs they started stop (`memberRemovalDeps`).
- **Deleting a person.** Every tool that reads a person first records them in `mia_thread_people` with the turn, before their data reaches the model; a person deleted meanwhile is neither linked nor read. Deleting a lead or a contact runs `purgePeopleMiaTx` under the delete's locks: each chat that read them loses the turns from the first that did, its name goes back to Chat, and the page says part of it was removed. A chat started from a lead's page goes whole. The person key has no cascade on purpose, so a delete path that forgets the purge fails instead of leaving a copy. A name a person typed into a question with no tool reading that person stays, as text people paste does elsewhere.
- **Who.** Brain is open to every member, so every member can start a job and decide a suggestion. An owner or admin turns Mia off for the organization, and `MIA_ENABLED=false` turns it off for the install.
- **What stays.** A finished run keeps neither input nor conversation. Suggestions hold quotes from the website or text a person gave, and no lead data can reach them, since those runs read none. A verdict holds passages from the lead's profile and messages, and goes with the person. Finished runs and decided suggestions follow `RETENTION_MIA_RUNS_DAYS`. Chat messages follow `RETENTION_MIA_MESSAGES_DAYS` one by one, so a chat in daily use loses its oldest turns, and a chat with none left goes too. A link whose turn retention removed takes the whole chat when that person is deleted.

## Conversations, Inbox and Actions

Code: `src/contexts/conversations`. Ingest entry points are `receiveInbound` and `receiveInboundLinkedIn` (`infrastructure/composition.ts`), which the outreach adapters call.

### Ingest

- The idempotency key is per provider message (`gmail:<mailbox>:<id>`, `linkedin:<account>:<id>`), so a replay stores nothing new.
- An unknown but usable sender becomes a person with source `inbound` and `lifecycle = 'lead'`. The LinkedIn sender resolves to the enrolled lead, else the lead with the sender's profile slug, else a new person. Echoes of our own messages are not stored.
- In the ingest transaction a real (non-auto) message turns open drafts of the conversation `stale`, runs the reply stop, remembers CC addresses and auto-assigns the conversation.
- **Quarantine.** Only messages that cannot be tied to anyone park as `identity_exceptions`: an email with an unusable sender address, and a LinkedIn message from a new chat whose sender has no slug and matches no lead. A known thread or a named lead never parks. Resolving at `/inbox/unmatched` replays the stored message under the chosen person; the organization comes from the exception row.

### A reply stops all outreach

`stopContactTx` with the `reply` trigger runs in the transaction that stores a genuine reply, on both channels. A threaded email reply raises it earlier, in the transaction that matches the send, so a message that fails to file still stops everything; filing then finds nothing left to stop. It takes the person's conversations and the person advisory lock (`lockPersonOutreachTx` in `src/platform/db/person-locks.ts`), has outreach's `haltEnrollmentsTx` end every `pending` or `active` enrollment of the person as `replied` (`stop_reason = 'replied'`, on every channel, campaign and account), interrupts their runs, and writes one `outreach.stopped_by_reply` event per person. The person is the one the conversation is filed under plus anyone in the organization with the sender's address, so mail without thread headers still stops. Auto-replies and unverified bounces skip the stop. Finished enrollments keep their status. A replay stops nothing.

#### One owner for stop

`stopContactTx(tx, target, trigger)` (`conversations/stopping/infrastructure/stop-contact.ts`) is the one way to stop contact, and `STOP_TABLE` (`conversations/stopping/domain/stop-table.ts`) declares what each trigger ends. `stop-contact.integration.test.ts` walks the table against real rows.

| Trigger | People | Enrollments | Reason | Runs end as | Drafts |
| --- | --- | --- | --- | --- | --- |
| `reply` | the person and the sender's address | every channel | `replied` | `reply` | the runs' |
| `bounce` | the address's owners | email only | `bounced` | `bounce`, email runs only | the runs' |
| `unsubscribe` | the address's owners | every channel | `unsubscribed` | `unsubscribed` | the runs' |
| `suppression` | the address's owners | every channel | `manual` | `suppressed` | the runs' |
| `sender_suppressed` | the address's owners | every channel | `unsubscribed` | `unsubscribed` | the runs', and the conversation's `awaiting_review` |
| `do_not_contact` | the person | every channel | `do_not_contact` | `do_not_contact` | every open draft of the person's conversations |
| `conversion` | the person | every channel, with the LinkedIn rows locked and the resolve retry cleared | `converted` | `converted` | the runs' |

The stop review rule lives in `conversations/stopping/infrastructure/stop-review-sql.ts`, and the baseline publishes it as the views `stop_review_open_messages` and `stop_review_open_people`. Outreach gates enrollment on the rule inside its own statements, such as an enroll by filter that counts and inserts in SQL, and it sits below conversations, so it reads `stop_review_open_people` through `outreach/infrastructure/stop-review-gate.ts`. A port would have to hand outreach's module-level stores an SQL fragment, which turns them into factories and moves every route that builds campaign deps into `src/composition`. `table-ownership.test.ts` lists each view with its owner and outside readers.

The differences are on purpose until someone changes them. A bounce is a fact about an address, so a LinkedIn enrollment or a run on a LinkedIn thread goes on, and the start-of-tick sweep (`interruptReason`) leaves that run alone too. `unsubscribe`, `suppression` and `sender_suppressed` say the person or a teammate wants contact stopped, so they reach every channel of the address's owners. Only `do_not_contact` settles the conversations and answers their stop reviews. Every trigger locks and ends in one order: the conversations of the people reached, their outreach locks, the mark (the suppression row or the `contact_policies` row), enrollments, runs. Each takes the outreach lock because a restore of a removed lead and a person delete read a person's marks under it and then write: without it, do not contact or a suppression could commit after that read, leaving a restored live enrollment for a marked person, or a deleted person marked do not contact whose address never reached the suppression list. Outreach reaches the entry through `ContactStop`, and the conversion through its `stopContact` port. `people` stays the writer of `contact_policies` and `suppression_list`.

`stopReasonLabel` exists twice on purpose: `outreach/domain/campaign-view.ts` labels an enrollment's `stop_reason` ("Replied") and `after-reply/domain/after-reply.ts` a run's reason ("The person replied"). An unknown reason humanizes in the first and reads "Stopped" in the second.

Whether a reply asked to stop has one reading: ingest stores `raw.stopAsked` from `detectsStopRequest`, and `replyAskedToStopSql` reads that flag and a pick's `stopRequested`. The patterns live only in `detectsStopRequest`, as one regex table for English, Korean, Japanese, Spanish, German and French, so SQL holds no copy to drift. A pattern added later does not reach replies already stored.

### AI providers

- The `ai` context owns every model call. A feature writes its prompt and its closed output schema in its own context, names its task in `ai/domain/ai-tasks.ts`, and asks `generateStructured` (`ai/application/structured.ts`) on a `LanguageModel`. The runner asks for JSON that fits the schema and checks the answer again with zod, because some providers only treat the schema as a hint.
- Two adapters cover three connections. `AnthropicMessagesModel` uses the official SDK (`@anthropic-ai/sdk`, pinned) for Anthropic itself and for Vercel AI Gateway, whose Anthropic Messages endpoint at `https://ai-gateway.vercel.sh` implements the same API. `OpenAiChatModel` speaks OpenAI Chat Completions for OpenRouter, with `response_format` `json_schema` (strict) and `provider.require_parameters`. Stable system text is marked cacheable: `cache_control` on Anthropic, and on OpenRouter for `anthropic/` models only.
- Integrations stores each key (`integration_accounts.kind = 'ai'`) and the model in `config.model`. With several keys saved, `config.primary` marks the one AI runs on; without a mark the order of `AI_CONNECTIONS` decides, so an organization that only saved an Anthropic key keeps it. A gateway connection has no default model: AI stays off on it until an owner or admin picks one from the gateway's model list (Vercel: Anthropic language models; OpenRouter: models with structured output support).
- Usage is recorded per job as input, output, cache read and cache write tokens, plus `costUsd` when the provider reports it (OpenRouter does).
- `AI_PROVIDER=fake` gives each feature its own fake (`FakeReplyAi`, `FakeGridAi`) and calls no model. A provider SDK may be imported only inside `src/contexts/ai`; `context-dependencies.test.ts` checks it.

### Reply types and type rules

- A reply type (`reply_types`) belongs to one of four fixed groups: Interested, Existing customer, Not interested and Other. A group carries no behavior, except the customer lock of Existing customer (`CUSTOMER_GROUP`).
- Each type holds two type rules, both seeded and read-only: Reply draft (`reply_draft`) and Follow-ups (`follow_ups`: `continue` or `stop`). Organizations cannot add, rename, archive or delete types, or change their rules. A pick sends nothing, since the draft approval is the gate for what goes out, so a second check on the label would duplicate that gate.
- `decideReplyType` (`domain/reply-type.ts`) is the only reader of the rules. The AI apply path, a person's type change and the Change type outcome lines all call it. One fixed rule decides whether an AI pick waits for a person: it moves a locked customer out of the group (`protected_customer`), it is the stop request type (`stop_request`), or its confidence is under `AI_PICK_CONFIDENCE_FLOOR`, 0.85 (`low_confidence`). Every other AI pick applies at once, and a person corrects a wrong one with Change type or Undo. A reply that asked to stop gets no draft and stops follow-ups, and follow-ups apply only to an email reply of a campaign in `ai_drafts` mode whose person is a lead. A campaign that starts no runs (paused, not started or archived, as `startableCampaignSql` reads it) reads as that state (`followUpModeFactsTx`), so no follow-ups apply and the Change type line names the state ("Follow-ups: none while the campaign is paused."). A run already going on such a campaign ends through the sweep when the conversation moves into a type whose Follow-ups rule is Stop.
- Each pick stores the rules it used in `reply_type_picks.rules`, and a run start for that reply, by the sweep or a person's Restart, reads them from there.
- `system_role` marks the two types that drive fixed paths, in place of their keys. `stop_request` (Asked to stop) always waits for a person, never drafts and stops follow-ups; `reply_types_stop_request_ck` holds its rules. `customer` (Customer question) stays in the customer group. A set has at most one type per role, and a type's role never changes.
- The customer lock follows the Existing customer group, by one rule for every move a person makes (`lockAfterPersonMove`): Change type, their own pick and Accept. Any move into the group locks, to any of its types or to the group alone, a move inside the group keeps the lock, and a move out of the group unlocks. Change type off the thread asks the person to confirm the move out; a pick or an Accept on the thread is that confirmation. Undo and a thread that turns private give back the lock the conversation had before the pick, which the pick keeps in `response.previousLocked`; a pick stored without it falls back to its previous group. An AI pick never sets the lock, and it holds (`protected_customer`) when it would move a locked person out of the group.
- A type change never marks the person do not contact: a move off the thread, a person's own pick, accepting or overriding an AI pick, and undo all leave contact alone, the stop request type included. Contact stops only through Stop contacting.
- Accepting a held stop request pick answers 409 with `code: "stop_review"`, and the client opens Stop contacting. Choosing the stop request type through Change type or an override is allowed and changes only the type.
- A person's type change and pick run `decideReplyType` with no confidence: `afterTypeChange` sets the workflow state from its draft decision, and a new follow-up run starts only when its follow-ups decision is `continue`. `personTypeDecisionTx` reads the facts in the write transaction, under the conversation lock.
- Progress belongs to deal stages. A reply type has no rank, and no pick waits to protect a position. `reply_type.changed` is the event a deal can follow.
- The AI may move a person to any type its rules allow, whatever type the person had before.
- Out of office stops follow-ups. Pausing them until the person is back is a later decision.

### AI classification

- `ai_jobs` (job `conversations.ai`) uses a lease and `SKIP LOCKED`. The tick sweeps conversations whose latest inbound message has no job. 3 attempts, retry delay `min(5 min, 2 s * 2^(attempts-1))`, a lease older than 5 minutes is taken over. With no AI provider configured the job releases the work without using an attempt.
- **Untrusted text.** Email text, names, knowledge and operator instructions sit in tags with a per-request nonce. The output is closed: one reply type key (the model field keeps the name `replyTypeKey`), confidence 0 to 1, a reason up to 500 characters. Zod checks it in the adapter and the use case.
- **Applying** (`reply-type-pick-policy.ts` over `decideReplyType`, deterministic). In order: hold a pick that moves a locked customer out of its group; hold the stop request type; hold below `AI_PICK_CONFIDENCE_FLOOR`; else auto-apply. A pick that applies with no draft and no stop request settles the conversation to `idle` (`settlesAfterAiPick`). The pick stores the hold reason and the rules it used. The write locks the conversation and compares `context_version` and `latest_inbound_message_id`; a mismatch stores a `stale` pick and changes nothing. Under that lock the store decides once, with the lock as it is then, and takes the status, hold reason, draft, settle and follow-ups from that one decision.
- **Stop requests.** A reply that asks to stop, or a pick of the stop request type, opens the type line in place with "Possible stop request." and Review stop request, which opens Stop contacting and asks how far the stop reaches. Actions shows the same row kind (`stop_review`) and opens the thread with `?stop=1`. Nothing stops contact on its own. Follow-ups do stop: the AI's pick of that reply keeps `response.stopRequested`, its run ends, and no new run starts for that reply, whatever type the AI or a person picks for it (`stopRequestedSql`, `startBlockedReason`). A person who picks a type before any AI pick read the reply, or in an organization with no AI provider, gets the same rule from the reply's text: `replyAskedToStop` reads the flag ingest stored from `detectsStopRequest` for the Change type outcomes, the person's decision and `loadStartOn`, and the person's pick stores `response.stopRequested` so the start sweep sees it too. No draft is queued for such a pick.
- **Stop reviews.** `stop_reviews` holds the fact that a person reviewed a reply's stop request, one row per reply. A pick's status plays no part, since an agent can move a pick. `personReviewedStopsTx` is the only writer (`stop-review-writer.test.ts`): a person's type change, pick, undo and do not contact write it, and an agent's call writes nothing. `stopReviewOpenSql` is the one rule, and the agent send gate and Actions both read it, so the row stays listed while the gate refuses, whatever the conversation's state. An agent may still change the type, accept or override a held pick or undo a pick, and stays refused. Accepting a held stop request answers `stop_review` for an agent too. A review belongs to its reply, so a newer reply asks again. Ingest stores `raw.stopAsked` when a reply's own words ask (`detectsStopRequest`), so the rule holds before any pick reads the reply and in an organization with no AI provider. Enrollment reads the same rule on every path, the Tables handoff and a LinkedIn search's campaign included: a person whose latest reply waits on a review is skipped (`skippedStopRequest`), since a new campaign would otherwise reach someone who asked to stop.
- **Unknown senders.** At most 50 AI replies a day for unknown senders (`channel_settings.general`, 0 blocks all). Over-cap jobs end `skipped` with reason `daily_cap`; an admin can requeue them.
- **Failure kinds** (`payload.failureKind`): `transient` and `lease` failures are requeued by the sweep with backoff from 15 minutes (capped at 6 hours, ceiling 5); `shape` and `permanent` wait for an admin (`POST /api/jobs/ai/requeue`, `/api/jobs/ai/[id]/requeue`).
- **Corrections.** A type change off the thread or a person's pick takes `expectedContextVersion` (409 on mismatch), bumps the version, retires open drafts and an AI pick held for a check (`stale`), and ends runs (`restartConversationWorkTx`). Every other version bump also retires a held pick (`advanceConversationContextTx`, the only writer of `context_version`): undo, do not contact, close, reopen and a newer reply. Nobody can accept that pick anymore, so its reply leaves "pending review" in the reply counts and counts as No type yet. A stop request does not end with its pick: the flag stays on the row and the reply stays open (see Stop reviews). A person's pick settles the AI's pick of the reply when one applied or waits; after a failed or stale AI pick it goes in as a pick of its own (`provider = 'human'`) with the conversation's type and lock before it as the previous ones, so Undo goes back to them. A person's pick for the latest reply also queues a fresh draft when its type writes one; a change off the thread writes none, and leaves a conversation whose type writes one in Next step. `GET /api/conversations/[id]/reply-type/outcomes` takes the same path (`?path=correct` or `?path=off_thread`), so its draft line says what that path writes. Each person's pick stores the rules of its type, and `reply_type.changed` carries them in `meta.rules`. Undo reverts only the latest pick while the conversation still carries it, and answers with what it retired: `draftsRetired`, `runEnded` and `draftJobCancelled`. A person's pick while the pick's draft job runs marks that job `rerun`: the run writes its draft stale, and the job goes back to the queue when the run ends, so `draftQueued` true means a draft for the new version is on its way. `draftJobCancelled` is true when the pick's queued draft job was cancelled or a running one can no longer write a draft to send: `insertDraft` locks the conversation and writes a draft whose context version is behind the conversation's as `stale`, and that draft retires no other draft.

### Drafts and approval

- **Who sends.** `approveAndSendDraft` is the only email reply sender, and LinkedIn replies go through `sendLinkedInReply`. Only these two take send deps (`ReplySendDeps`, `LinkedInReplySendDeps`), built in `reply-send-composition.ts`. Three modules import it: the two Send routes and the MCP `send_reply` tool. Every other use case, AI job and MCP tool gets deps whose mail and LinkedIn ports look and cannot send; `reply-send-imports.test.ts` checks the import graph. Any member may edit, regenerate, discard, approve and send; an agent sends only under "Agent sends".
- **Brain in prompts.** Prompts read each item's rendered text (see "Brain"). `PROMPT_KINDS` lists the kinds they may read: an ICP or a qualification is internal, and competitors and testimonials need rules of their own first. `selectKnowledge` takes always-included documents first (3,000 characters each, 5,000 together while others compete), then documents by shared step tags, within 8,000 characters. A draft's stored request names the versions it used.
- Discard and Regenerate take the `revision` the person saw, as Edit and Send do: a stale tab answers 409 and the newer text stays.
- A new draft turns other open drafts of the conversation and channel `stale`. Regenerate writes a new row and discards the old one. `drafts.revision` counts edits.
- A draft a person asks for (Write draft, Regenerate) that `insertDraft` stores stale, because the conversation's version moved while the AI wrote, answers 409 "The thread changed while the draft was written." The jobs keep writing such drafts stale without an error.
- **Manual replies.** `POST /api/inbox/[id]/draft` with `{ subject, bodyText, cc? }` writes a draft (`provider = "manual"`) that still goes through `approveAndSendDraft`. Subject 1 to 998, body 1 to 100,000 characters; AI bodies cap at 20,000. No AI key needed.
- **Send.** The use case checks status `awaiting_review`, the revision the person saw and `context_version`. It writes the `send_attempts` row (idempotency key unique within the organization, snapshot of subject, text, recipient, CC and headers) before the provider call, then re-checks suppression, do not contact, CCs and mailbox state. The recipient comes from the person, never from the request. Mail reuses the outreach path: own Message-ID, `In-Reply-To`, `References`, Gmail thread id, signature, `List-Unsubscribe`.
- **One reply in flight.** A thread holds at most one draft in `sending` or `delivery_uncertain` (`IN_FLIGHT_DRAFT_STATUSES`), on both channels; the partial unique index `drafts_one_in_flight_uq` enforces it. Email approval and the LinkedIn claim share one lock order: the conversation `FOR UPDATE`, then the draft. Email approval refuses a draft of another channel before it takes any lock. Email ingest takes the conversation's key share with its message insert and then retires drafts, so an approval that locked the draft first would deadlock with it. Both refuse with 409 while another reply of the thread is in flight ("A reply is already being sent in this thread." or "An earlier reply in this thread has an unconfirmed outcome. ...", "chat" on LinkedIn), checked before the draft lock. A draft that is itself in flight gets its status refusal instead ("This draft is sending and cannot be sent."). A `drafts_one_in_flight_uq` violation, which only a writer that skips the conversation lock can cause, answers 409 "Another reply in this thread started sending first. Reload the thread." ("chat" on LinkedIn). Writing a manual draft checks the same unit: a reply in flight on the thread refuses it with the same sentences, and a reply in flight on another thread of the conversation (a LinkedIn chat beside the email thread) leaves it free.
- **Outcomes.** Definite refusal: attempt `failed`, draft back to `awaiting_review`. Unknown: attempt and draft `delivery_uncertain`, never resent. `conversations.reply-reconcile` settles a found message as `reconciled` after 10 minutes; a `sending` attempt with no outcome after 30 minutes turns uncertain. A person resolves uncertainty with "Confirm delivered" or "Not delivered" and a required note. Resolving locks the attempt, then the draft, the order the reconcilers' settle takes. After a send the conversation moves to `waiting`.

### Reply send rules

- **One table.** `conversations/domain/reply-send.ts` holds the rules that decide whether a reply may go out, and `REPLY_REFUSALS` holds one row per reason: the error class, which sets the status, and the sentence. A reason the person fixes by editing the text (`empty_text`, `text_too_long`) is a `ValidationError` (422); every other reason conflicts with the state of the conversation (`ConflictError`, 409). Blank text answers 422 "The reply cannot be empty." on both channels. The stores keep their own lock order and the integrity guards (an unknown id, a key of another draft or conversation, a draft that moved conversation, `drafts_one_in_flight_uq`), and call the rules in this order:
  - `checkConversationOpen`: closed reply handling (`conversations.workflow_state = 'closed'`) refuses with "Reply handling is marked done. Reopen it to reply." A close bumps the context version, so a draft written after it would pass the version check; this rule stops it.
  - `checkThreadWritable`: the conversation is the channel's ("This is not an email conversation.", "This is not a LinkedIn conversation."), active, and has an email address or a LinkedIn chat and account.
  - `checkNoneInFlight`: one reply in flight per thread (see "One reply in flight").
  - `checkDraftCurrent`: the draft awaits review at the revision the person saw and was written for the current context version. A stale draft names why it went stale (`drafts.error`, such as "A person marked reply handling done after this draft was written.") followed by "Review the thread and regenerate the draft." A draft whose version moved turns stale with "A newer message arrived after this draft was written." and answers with that reason.
  - `checkReplyText`: CRLF to LF, trimmed, not empty, at most 100,000 characters on email and 8,000 on LinkedIn.
  - LinkedIn only, after the account lock: `checkAccountReady` with `replyBlock`.
  - An agent's send only, after every rule above: the `agent_*` rows ("Agent sends").
- **Typed drafts and AI drafts.** `createManualDraft` writes no send, but it calls `checkConversationOpen` and `checkThreadWritable` too, so a person never types a reply that could not go out: a draft written while handling is marked done would fail at send, and after Reopen its version is behind. It then checks suppression, do not contact and a reply in flight on the conversation. Write a draft and Regenerate (`requestDraft`, `regenerateDraft`) call `checkConversationOpen`, and `canGenerate` is false while handling is marked done. `insertDraftTx` checks the same state under its conversation lock for every writer: a draft job that finishes after the close writes nothing and counts `handling_closed`, the follow-up engine reads it as stopped, and a person's request answers the closed refusal. An edit saves the text the send takes (`checkReplyText` on both channels), so an edit that blanks the draft answers 422 on email and LinkedIn alike. The email reply card shows one line in place of the composer, Write a draft, Regenerate and "Edit and send anyway" (`PanelData.closed`, the refusal sentence, with a link to Reopen in Next step); the LinkedIn card shows it as its `issue` and offers no Write a draft (`markedDone`). The stale reasons a send rule writes (`NEWER_MESSAGE`, `MARKED_DONE`) live in the same module, so the copy scan reads them.
- **A close and a send in flight.** A send reads the workflow state after it locks the thread `FOR UPDATE` and holds that lock to its commit. `closeConversation` locks the conversation `FOR NO KEY UPDATE`, then takes `FOR SHARE` on the conversation's threads: it waits for a send in progress, which then lands before the close, and a send that starts later waits for the close and reads it. A conversation lock on the send instead would deadlock: AI draft writes, typed drafts and the follow-up engine lock the conversation and then take a key share on the thread through the draft insert, the reverse order. The close's conversation lock is `NO KEY UPDATE`, as every writer lock on a conversation is (`docs/database.md`, "Lock modes"): a LinkedIn send inserts its draft while it holds the thread, and that insert takes a key share on the conversation.

### Agent sends

An agent sends a reply with `send_reply` over MCP. The tool calls `approveAndSendDraft` or `sendLinkedInReply` with the token's person as the actor and `via` set, so every person's rule applies, and then the agent rules in `conversations/infrastructure/agent-reply-gate.ts`.

- **Policy.** `MCP_SEND_ENABLED` (default true) lets the install allow agent sends. Each organization chooses `agentSendMode` in its `mcp` settings, under Settings, Organization, "Agents can send": `off` (the default), `replies`, or `replies_and_campaigns`. `agentSendPolicy` (`agent-access/domain/mcp-policy.ts`) decides from the install switch, the settings and the token row; a revoked or expired token, a token without `mcp:send`, and a token whose `policy_epoch` differs from the organization's `agentSendEpoch` cannot send. Turning the mode to `off` moves the epoch past the stored one and past every token's, inside the save, so turning it on again needs new send tokens. `tools/list` leaves `send_reply` out while the policy refuses.
- **Locks.** An agent reply takes the organization's `agent-send` advisory lock exclusive after its row locks (email: conversation, draft; LinkedIn: conversation, draft, and the account after the lock), then reads the policy and counts in later statements. A policy save, a token revoke and a member change take the same lock exclusive first. An agent action that starts after one of them answers sees the new state; one that already holds the lock finishes. A person's send takes no advisory lock.
- **Rules.** Each refusal is a 409 `ConflictError` with `details.code`, in this order:
  - `agent_send_off`: the policy refuses replies.
  - `agent_unverified_recipient`: the conversation's person is not one a campaign reached there, and no person in the organization replied there. Email: a `sent` campaign send on the conversation's thread and mailbox whose enrollment is the conversation's person now. LinkedIn: a `sent` campaign send from the conversation's account to the conversation's person. Either channel: a `sent` or `reconciled` attempt with `origin = 'person'` on the conversation.
  - `agent_stop_requested`: a pick reads the latest message as a request to stop, or its own words ask, and no person reviewed it (`stopReviewOpen`).
  - `agent_cc_not_allowed`: the draft has CC addresses.
  - `agent_send_paused`: the organization's Sending pause or `PAUSE_OUTBOUND`.
  - `agent_daily_cap` with `retryAfterSeconds` to midnight UTC: today's agent attempts reached `agentReplyCaps` for the organization (100), the token's person (50) or, on email, the mailbox (30). Attempts in `sending`, `sent`, `delivery_uncertain` and `reconciled` count; a failed one does not.
  - `agent_reply_gap` with `retryAfterSeconds`: an agent attempt on the same conversation in the last 24 hours, on either channel.
- **LinkedIn.** An agent sends a saved draft (`draftId`, `revision`) as it stands: the text is the stored body, the revision stays, and the composer's open-draft path does not run. A call without a draft answers 422. An agent types a LinkedIn draft with `write_reply_draft` `create_manual` (`createManualDraft` with `channel: "linkedin"`).
- **Records.** `send_attempts.origin` is `agent`, with `mcp_token_id` and `client_name`. The `draft.sent` event carries `meta.via`, the stored message `raw.sentVia` (the token name), and the thread marks it "Sent by an agent ({token name})". `send_reply` answers `retryable` true for a definite failure and for a block that leaves the draft in review; `delivery_uncertain` tells the agent not to send again.

### MCP OAuth

- `@better-auth/mcp` and `@better-auth/cimd` run the OAuth server at the issuer `<APP_URL>/api/auth`, only where `APP_URL` is HTTPS or loopback (`mcpOAuthAvailable`). The versions stay pinned, since these plugins are young.
- **One grant, one row.** A grant is an app, a person and the organization active when they agreed. Its `mcp_tokens` row (`kind = 'oauth'`, `oauth_grant_id = <org>:<user>:<client>`) decides every request, as a personal token's does. Better Auth has no revoke hook, so the design needs none: revoking the row stops an unexpired access token at once, and also removes the consent and refresh tokens, so the app must ask the person again. A person who agrees again brings the same row back, and an access token from before the revoke then works until it expires.
- **Consent has one door.** `/oauth2/consent` stays off the endpoint allow-list; `POST /api/oauth/consent` writes the row first and then calls it. A token with no row would be refused with no way to recover. The page offers what `tokenScopesProblem` allows, never preselects sending, and refuses an organization other than the one it showed.
- **Tokens.** Access tokens are JWTs for one hour. `verifyMcpAccessToken` checks issuer, audience `<APP_URL>/api/mcp` and type `at+jwt`, so a session JWT does not pass. The token's scopes can only narrow the row's. A token bound to a DPoP key is refused, and the metadata routes do not offer DPoP, because the endpoint checks no proofs.
- **Clients.** A client metadata document proves an app controls its address, and the consent page names that host. `MCP_OAUTH_DCR` (default on) also lets a client register itself, 20 an hour per address, because clients that publish no document could not connect at all; the page then says MiaSDR cannot confirm the name.
- A connected app does not count against the limit of 10 personal tokens. `legacy: "stateless"` stays, unlike the plugin's advice, because tokens and older clients still use it. A 2025-11-25 client names itself only in `initialize`, so the answer carries the name in `Mcp-Session-Id` and the activity log reads it back from there (`legacy-connection.ts`). A column on the token would misname calls when two clients share a token, and it would cost a write per connection.

### MCP Apps cards

- `write_reply_draft` and `preview_campaign_launch` name a card (`_tools/cards.ts`) in `_meta.ui.resourceUri`. A token reads a card only while it sees the tool.
- A card displays the tool's answer and opens MiaSDR. It holds no send or start button, so "Agent sends" stays the only way an agent sends. It builds the page with `textContent`, since an answer carries strangers' text.
- The pages speak the MCP Apps protocol themselves, in about 50 lines, instead of bundling `@modelcontextprotocol/ext-apps`.

### LinkedIn replies

- A typed reply is a `drafts` row (`channel = 'linkedin'`, null subject) plus a `send_attempts` row (`provider = 'linkedin'`). Pressing Send is the approval. `POST /api/inbox/[id]/linkedin-reply` takes optional `draftId` and `revision` to send an AI draft with the person's edits.
- The claim locks the conversation, then the target draft and the account, refuses while a reply of the chat is `sending` or `delivery_uncertain`, and applies `replyBlock`: account connected, not paused, under the daily message cap, outside the reply gap. A refusal answers 409 with `code` (`not_connected`, `paused`, `daily_cap`, `too_fast`) and writes nothing. Working hours do not apply.
- AI drafts for LinkedIn have no subject and at most 8,000 characters (`MAX_LINKEDIN_REPLY`). The email approve route refuses a LinkedIn draft.
- `conversations.linkedin-reply-reconcile` searches the chat by text after 10 minutes; missing after 30 minutes, or LinkedIn not answering by then, turns uncertain. It never sends.

### CC

- Ingest upserts `lead_ccs` for the conversation's person from Cc and Resent-Cc, excluding the lead, our mailboxes, the sender and anything past 50. Auto-replies add nothing.
- A reply can CC only addresses already in `lead_ccs` for that person, at most 20, none suppressed or belonging to a do-not-contact person (422 or 409). `drafts.cc` holds the list; a CC change bumps the revision. `checkBlockers` re-checks every CC after the ledger row exists (`cc_blocked`). No BCC, no free-typed addresses.

### Send status tables

Store queries compare and set on the previous status; the final status triggers reject any change out of a final status (SQLSTATE 23514). The one exception is the engines' re-claim `failed -> sending` with the attempt raised by one. The enrollment holds the cap (see Attempt cap under Send engine); the trigger holds only the step of one.

`sends` (campaign and test; `sent` and `failed` are final):

| From | To | Writer |
|---|---|---|
| (insert) | `sending` | claim |
| `sending` | `sent`, `failed`, `unknown` | the worker that made the call (`fromCall`) |
| `sending`, `unknown` | `sent`, `failed` | reconcile |
| `unknown` | `sent`, `failed` | a person's answer, under the row lock |

`outreach/domain/send-status.ts` holds the statuses (`SEND_STATUSES`, which the `sends_status_ck` check is built from) and every set a store filters on: `SEND_COUNTED` (limits, the step a claim skips, "already contacted"), `SEND_UNRESOLVED` (reconcilers, in-flight checks), `SEND_PROGRESS` (what a restore counts as done) and `SEND_OUTCOMES` (daily analytics). The analytics totals map each status to a column through a `Record` over `SendStatus`, so a new status does not compile until the totals count it. The `send_attempts` count in `countMessagesToday` repeats conversations' `ATTEMPT_COUNTED`, because outreach sits below conversations and cannot import it.

`send_attempts` (email and LinkedIn replies; `sent`, `reconciled`, `failed` are final):

| From | To | Writer |
|---|---|---|
| (insert) | `sending` | claim, unique idempotency key |
| `sending` | `sent`, `failed`, `delivery_uncertain` | the worker that made the call |
| `sending`, `delivery_uncertain` | `reconciled` | reconcile or a person's "delivered" (note required) |
| `delivery_uncertain` | `failed` | a person's "not delivered" with a note |

A draft changes status only in the transaction where its attempt moved, filtered on the draft's expected status.

### Visibility

Every member sees every conversation of the organization. Every store call filters by organization; a foreign id answers 404.

### Inbox views

- Inbox lists conversations. Views: All, Unread, Important, Sent, Replied, Out of office, Automated and Scheduled. `/inbox?view=action` redirects to `/actions`.
- **Automated** means the latest inbound message carries `raw.autoReply` or `raw.possibleBounce`, or its sender or subject matches the patterns in `domain/inbox-filter.ts` (one source for JavaScript and Postgres `~*`). All hides these threads and says how many; search still finds them.
- **Scheduled** is read-only: the next step of active enrollments in active campaigns and scheduled follow-up steps of active runs, by send time. Paused campaigns drop out.
- Filters are URL params (`lead`, `campaign`, `mailbox`, `type`, `group`, `range`, `from`, `to`, `q`, `view`, `page`). Date filters read whole days in the organization's zone. Search covers the person's name and email and the subject and body of every message in the thread, with LIKE wildcards escaped.
- `unreadCounts` counts the inbound messages without `opened_at`, auto-replies excluded, in total and per channel. The app layout reads it for the sidebar badge. Opening a thread marks it read through an explicit POST.

### Actions work queue

`/actions` is the queue of work that waits for a person. Read model: `conversations/actions/infrastructure/work-queue-read.ts`; writes in `drizzle-reply-handling-store.ts`.

- **Membership.** A conversation is in the queue when it is `action_required`, or `waiting` with `next_action_at` due. In any state it is also there while a stop request in it is not reviewed or an agent's send is unconfirmed, because no one else may have seen it. A `next_step` conversation with an open task leaves the queue, because the task covers it. A conversation counts once.
- **Groups.** The first match decides: problem (a `failed` or `delivery_uncertain` draft, or a failed AI job for the newest inbound message), reply (an `awaiting_review` draft), AI picks (`ai_pick`: a stop request to review, or a held pick), follow-up (`waiting` and due), next step. The page shows them in the order problem, reply, follow-up, AI picks, next step.
- **Assignment.** `conversations.assigned_to` names the member who handles the replies, with `assigned_source` of `auto`, `human` or `cleared`. The screen word is Assigned to; Owner stays the deal field (`deals.owner_user_id`).
  - Auto-assign: the first inbound message of an unassigned conversation goes to the creator of the person's newest non-removed regular-campaign enrollment whose creator is still a member. It never replaces a person's choice; choosing Nobody sets `cleared` and auto-assign skips the conversation.
  - Claim: any member can take an unassigned visible conversation. Assign: any member can give a visible conversation to a member or to nobody, with `expectedAssignedTo`; a mismatch answers 409. Neither changes `context_version` or retires a draft.
  - `conversations_assigned_to_fk` points at `members` with `ON DELETE SET NULL (assigned_to)`, so a member who leaves leaves their conversations unassigned.
  - Route: `/api/conversations/[id]/assignee`. Every change writes an `assignee.changed` event.
- **Scopes.** Mine, Unassigned and Others split the queue by assignee and add up to the total. The page opens on Mine for every role, and the sidebar Actions number is Mine only. Unconfirmed campaign sends, unmatched senders and dead inbound events (owners and admins only) are shared work outside the scopes.
- **Waiting since.** Problem items wait since the failure was recorded. Follow-ups wait since `next_action_at` and read as overdue; they stay out of the oldest-wait sentence. Every other group waits since the last inbound message.
- **Ordering.** Inside a group the item that has waited longest comes first, keyed on (waiting time, conversation id). Paging is keyset per group, 50 by default and 200 at most. Counts for all scopes come from one pass.
- **Working the queue.** A thread opened from Actions offers Back to Actions and Next in queue (`getNextQueueItem`, same order as the list). A held AI pick settles in its row by the same server rules as on the thread, and an applied pick asks nothing, so it has no row. A settled row stays on screen as one line that says what happened. The queue offers no Undo; the thread keeps Change type and the AI pick's Undo.
- **Home.** Actions is the page a signed-in person lands on (`HOME` in `src/app/_lib/home.ts`): sign-in, an accepted invitation, a hidden setup guide and a missing page all go there, and Actions leads the sidebar. Lavender marks only its count; Inbox unread is a muted number, since the replies that need a person already count here.
- Date filters use the organization's zone.

## Deals and CRM

### Leads and CRM

MiaSDR is an outbound tool first. A person starts as a lead in Leads, Campaigns and the Inbox. The CRM group in the sidebar holds Pipeline (deals), Contacts and Companies. An Inbox thread is a conversation, in the UI and in the code.

#### Lifecycle model

- One `people` row per human. `people.lifecycle` (`lead` or `contact`) decides which screens list the person. Conversion copies nothing. A human who writes from a second address is a second row; MiaSDR has no person merge.
- `people.converted_at` is set for a contact and null for a lead (CHECK `people_converted_at_ck`). The trigger `people_lifecycle_trg` rejects contact to lead and any change of `converted_at` once set. Conversion goes one way: deleting the last deal leaves the person a contact.
- `leadFilterWhere` (`people/infrastructure/queries.ts`) applies `lifecycle ?? 'lead'`, so every lead list, export, id selection, delete-matching and neighbor query returns leads unless the filter says `contact` or `all`. The Contacts list uses the partial index `people_org_contacts_idx`.
- Unknown inbound senders arrive as `lifecycle = 'lead'`.
- A contact's replies still land in the Inbox and Actions and may queue an approval-gated reply draft. No follow-up run starts for a contact: the follow-up store and engine filter `p.lifecycle <> 'contact'`, and `createRunOn` re-checks after the conversation lock.
- The Existing customer group (reply type Customer question, key `customer`) and a Won deal stay independent. Deal stages carry no stop rule; the Follow-ups rule, the stop request type and the customer lock belong to reply types only.
- A do-not-contact or suppressed person can still get a deal. The screens show the flags.

| Invariant | Enforced by |
|---|---|
| `lifecycle` is `lead` or `contact` | `people_lifecycle_ck` |
| A contact never returns to lead | `people_lifecycle_trg` |
| A contact has no pending or active enrollment | conversion stops them; `notContactSql` in every candidate select and restore; the triggers `campaign_enrollments_contact_ins_trg` and `campaign_enrollments_contact_upd_trg` |
| A deal's person is a contact and never changes | `deals_contact_trg`, `deals_person_trg` |
| `closed_at` and `lost_reason` match the stage kind | `deals_closed_at_ck`, `deals_lost_reason_ck` through `deals.stage_kind` |
| A stage's kind never changes | `deal_stages_kind_trg` |
| A stage with deals cannot be deleted | `deals_stage_fk` RESTRICT |
| An amount has a currency | `deals_currency_pair_ck` |

#### Contact guard on enrollment

- The two enrollment triggers stay narrow. The INSERT trigger fires for `pending` or `active`, the UPDATE trigger only on a move from a non-live to a live status. Both read `people.lifecycle` `FOR SHARE` and raise `check_violation` with the message `contact_cannot_be_enrolled`. A trigger on every status write deadlocked with `markSent` and the LinkedIn webhook loop, so `pending` to `active` and every move to a final status never read `people`.
- `notContactSql` (`outreach/infrastructure/contact-guard.ts`) filters enroll-by-search, LinkedIn enroll-by-query, picked leads, the search sink and the grid handoff. Each INSERT runs a chunk in a savepoint; on `contact_cannot_be_enrolled` the chunk rolls back, re-selects with `notContactSql` and counts the dropped people as `skippedContact`.
- Skip precedence: `ENROLL_BLOCKS`. Restore refuses a contact. The grid handoff reports "Is a contact".
- A send claimed before a conversion commits can still reach the provider, because the claim commits first and `checkBlockers` reads the enrollment without a lock. The `sends` row keeps the provider's outcome.

#### Context boundaries

- `src/contexts/deals` owns `deals` and `deal_stages`. Its one cross-context write port is `ConvertLead`. `deals/infrastructure/crm-read.ts` is the read model of the CRM screens: read-only SQL over `people`, `companies`, `deals`, `deal_stages` and `events`, with a test that pins the columns it reads.
- The people context owns `people`, `companies` and reachability (`contact_policies`, `suppression_list`): `markConverted`, `convertToContact`, `previewConvert`, `makeContact`, `addContact`, the company use cases, `personSummaries` and `searchPeople` (`people/infrastructure/people-directory.ts`).
- Outreach owns `haltEnrollmentsTx`, `liveEnrollmentCounts`, `latestRepliedEnrollment`, `enrollmentSources` (`drizzle-conversion-outreach.ts`), `notContactSql` and the delete side in `person-outreach.ts`.
- Conversations owns `lockPersonConversations`, `lockPersonConversationRows`, `peopleWithHistory`, `previewPersonRunStop`, `appendPersonEvent`, `activeThreadOfPerson` and `listPersonEvents` (`person-handling.ts`), `stopContactTx`, plus `purgePersonHandling` (`person-purge.ts`). `events` is declared in conversations; every person event goes through `appendPersonEvent`.
- The people context imports only identity and tenancy. The wiring that needs deals or outreach lives in `src/composition/person-lifecycle.ts`, which routes import and no context does.
- `src/composition/deals.ts` is the composition root of the conversion and the deal use cases.
- "CRM" names only the screen group of deals, contacts and companies. Reply handling lives in `conversations/**/reply-handling*.ts` and answers on `/api/conversations`, `/api/reply-type-picks` and `/api/settings/replies`.

#### Conversion and lock order

`convertToContact(deps, tx, { reason, guard? })` (people) is the one transition. `createDealFromLead` runs it through `ConvertLead` and inserts the deal in the same transaction, so both commit or neither does. `makeContact` runs it with `reason: "added"` and no deal. In order:

1. Lock the person: the person's `conversations` rows `FOR UPDATE` in id order, then the person advisory lock (`lockPersonOutreachTx`). `lockPersonForConversion` in `conversations/infrastructure/person-handling.ts`, which owns `conversations`, does this; `src/composition/deals.ts` passes it to the conversion.
2. Re-read `people.lifecycle`. A contact returns `changed: false` and nothing else happens.
3. `markConverted` sets `lifecycle` and `converted_at`.
4. `stopContactTx` with the `conversion` trigger has `haltEnrollmentsTx` end `pending` and `active` enrollments as `cancelled` with `stop_reason = 'converted'` (`haltOutcome("converted")`) and clear the LinkedIn resolve retry time. Other statuses stay.
5. The same call ends active and paused runs with reason `converted` and retires every unsent draft of an open run step. In hand-off mode no run exists and the Inbox reply draft survives.
6. `appendPersonEvent` writes `lifecycle.converted` with the counts in `meta`.

Lock order per person: conversations, the person advisory lock, the `people` row, the person's marks (`contact_policies`, the suppression row), enrollments, runs. Several people go in id order at each step. Every `stopContactTx` trigger takes this order, do not contact and the address triggers included. Both callers of `advanceRunTx` lock the conversation first, so it fits too. One exception remains: ingest of a reply filed under one person from another person's address. It holds the filed person's conversations from the moment it stores the message, before it learns the sender, so it can take the sender's conversations out of id order. It takes both before any advisory lock, so a cycle needs a second writer that crosses the same two people, such as a second such reply or an address trigger when two people share the address. Nothing can reorder that without locking people the message may not belong to, so Postgres breaks the cycle and the batch files the message again on the next tick. A person transaction therefore still runs with `lock_timeout` `CONVERSION_LOCK_TIMEOUT` (5 s) and drops to `HELD_LOCK_TIMEOUT` (300 ms) once it holds the person's conversations or advisory lock. Postgres breaks a lock cycle in the waiter whose `deadlock_timeout` (1 s by default) runs out first; the shorter wait makes the conversion give way, roll back and retry, while the writer that cannot retry commits. `retryOnce` runs the transaction once more on SQLSTATE 40P01 or 55P03 and answers 409 `try_again` on a second failure.

The enrollments a conversion cancels show the stop label "Became a contact" (`stopReasonNote` and `stopReasonDetail` in `outreach/domain/campaign-view.ts`).

#### Deals and stages

- A deal has five fields a person fills in: title (1 to 200), stage, owner (`owner_user_id`, SET NULL on user delete), amount (`amount_minor`, bigint 0 to 2^53 - 1, with an ISO 4217 `currency` from `CURRENCY_EXPONENTS`) and `expected_close_on`. System fields: `closed_at`, `lost_reason` (at most 500), `stage_changed_at`, `source_enrollment_id`, `idempotency_key`, `version`, `created_by`. A deal has no `company_id`; its company is the person's company.
- `source_enrollment_id` is the person's replied enrollment at conversion time (latest by `updated_at desc, id desc`), with `ON DELETE SET NULL (source_enrollment_id)`. The UI shows "From {campaign}" for a regular campaign only.
- One pipeline per organization: `deal_stages` with `kind` `open`, `won` or `lost` and a `position` unique per organization, `DEFERRABLE INITIALLY DEFERRED` so a reorder can swap two rows. The defaults are New, Meeting, Proposal, Won and Lost.
- `ensureStages(tx, org)` (`drizzle-deal-store.ts`) lists the stages without a lock and takes the organization advisory lock only when none exist. `GET /api/deal-stages` never writes: it returns the defaults flagged `virtual: true`, and `POST /api/deal-stages/defaults` creates them.
- Stage settings answer 409 `name_taken` (names are unique ignoring case), 409 `stage_in_use` with the deal count, and 409 `last_of_kind`: one open, one won and one lost stage always exist, open before won before lost. Each change writes an audit row (`deal_stage.created`, `renamed`, `reordered`, `deleted`, `defaults_created`).
- Any member can use every CRM screen. Pipeline stages and custom fields change only by an owner or admin.

| Use case | Rules |
|---|---|
| `createDealFromLead` | Replays a stored `(organization_id, person_id, idempotency_key)` with 200. 409 `already_converted` for a contact. |
| `createDealsFromLeads` | Up to 200 ids per request (`MAX_BULK_CONVERT_IDS`) and a 20 s budget (`BULK_TIME_BUDGET_MS`); one transaction per person. Skip reasons: `already_converted`, `not_found`, `failed`, `retryable`. The dialog sends the `retryable` ids once more. A Lost stage answers 422, since each lost deal needs its own reason. |
| `createDealForContact` | Needs an idempotency key; 422 for a lead. |
| `moveDealStage` | Needs the current `version`; 409 `stale_version`. A lost stage needs a reason (422). |
| `deleteDeal` | Open stages only (409 `deal_closed`). `DELETE /api/deals/[id]?expectedVersion=` checks the version when given. |

Events: `deal.created`, `deal.stage_changed`, `deal.updated` and `deal.deleted`, each with `person_id` set and the deal id in `meta`. Activity reads `deal.stage_changed` as "Moved deal to {stage}", `reply_type.changed` as "Changed the reply type" and `lifecycle.converted` as "Became a contact".

#### Pipeline board and lists

- The board shows one column per stage in position order, newest stage move first, 25 cards per column (`BOARD_LIMIT`, at most 100) with a cursor for "N more". Won and Lost columns hold deals closed in the last 30 days unless Show all is on. Column totals per currency travel as decimal strings, because a sum can pass 2^53 - 1.
- `primaryDeal` (`deals/domain/primary-deal.ts`: open first, then newest by creation, then the higher id) names a contact's open deal and the Latest deal column; `crm-read`'s `latestDealJoin` orders the same way and a test compares the two.
- Contacts lists Email, Latest deal, Deal owner and Reach, 25 per page, with `owner` (a member id, `me` or `none`) and `stage` filters. Malformed values answer 422; unknown ids list nothing. Contacts has bulk select, Export CSV (`/api/contacts/export`, dates in the organization zone) and bulk Mark do not contact.
- A contact carries no lead status. Contact since and the source campaign are Details facts; the deal stage shows in the Deals section.
- `previewConvert` (up to 500 ids; the bulk dialog sums chunks) feeds the effects text in `crm/_components/deal-effects.ts`, for example "Stops 2 campaign enrollments. Ends 1 follow-up in progress." Lines with a zero count drop. Each conversion dialog states "{Name} cannot go back to Leads or join a campaign again", and a bulk conversion above 50 leads (`SECOND_CONFIRM_ABOVE`) asks a second time.

### Contacts and Companies CRUD

#### Vocabulary

| Product word | Meaning and code name | Where it shows |
|---|---|---|
| Other domains | Further domains of one company: `company_domain_aliases`. The UI never says "alias". | The company Details row, the merge preview, the delete company text. |
| Listed in Companies | `companies.crm_listed_at IS NOT NULL`, or a contact has the company's `company_id`. | Add company, the company page empty state, the merge picker's "Leads only" mark. |
| Make contact | `makeContact`, an event `lifecycle.converted` with `meta.reason = "added"`. | The lead page button and Add contact's matching-lead step. |
| Email suppressed | A `suppression_list` row for the address (the Reachability word). | The delete dialog's line "{email} stays Email suppressed." |

PRODUCT.md Terminology carries Other domains, Listed in Companies and Make contact, and the line "A lead becomes a contact when you create a deal from it or make it a contact." `src/architecture/docs-vocabulary.test.ts` pins them.

#### Add contact, Make contact, Add company

- Add contact (`people/application/add-contact.ts`) inserts `lifecycle = 'contact'` with `converted_at = now()` and writes `contact.added`. The order: field plan, replay by creation key (8 to 200 characters), identity match, company, insert, event.
- The identity match tries email, then the LinkedIn slug, against `people_org_email_uq` and `people_org_linkedin_uq`. A match answers 409 `lead_exists` or `contact_exists` and writes nothing. The client offers to make the matching lead a contact, which keeps the lead's own details and drops the typed values.
- "Also create a deal" runs `addContactWithDeal` (deals) over the `CreateContact` port, so the contact and its deal commit together.
- Make contact (`POST /api/leads/[id]/make-contact`) converts without a deal. It answers 409 `already_converted`.
- The person form and Add contact never edit an existing company. The repository resolves the domain first (`resolveCompanyDomain`) and answers 422 "Rename {Company} on its company page." when the request names that company differently. The form shows an existing company as a link and asks for a name for a new domain only. The company page edits name, LinkedIn page and company fields (`updateCompany`, `PATCH /api/companies/[id]`); the domain stays read-only.
- Add company (`addCompany`) inserts a listed company for a new domain and lists a company that had leads only. A listed company's domain or another domain of a company answers 409 `company_exists` with `viaAlias`. Audit: `company.created`.

#### Domains

- A company has one domain and any number of other domains. A domain is a company domain or an alias in one organization, never both: `companies_org_domain_uq`, `company_domain_aliases_org_domain_uq` and the guard triggers `companies_domain_not_alias_trg` and `company_aliases_not_domain_trg` back the rule.
- Every writer of one domain takes the advisory lock `leads-company-domain:{org}:{domain}` and resolves aliases first. The import holds `leads-import:{org}` instead, and merge and company delete take that lock first, so an import never sees half a merge. The import maps aliases before `plan()`.
- Every company write bumps `companies.version`. The merge and the company delete compare it with what the dialog showed.
- `crm_listed_at` is stamped by Add company, by a merge (on the kept company) and by any use case that removes a company's last contact. No trigger writes it and nothing clears it, so a listed company stays listed until someone deletes or merges it.

#### Company merge and delete

You pick the company to keep. `mergeCompanies` runs one transaction in this order:

1. Replay check, so a repeated merge answers its first result.
2. `leads-import:{org}`, then the held-lock timeout.
3. The domain locks of both companies and the other company's existing aliases.
4. The company field registry lock.
5. The other company's people, then both company rows `FOR UPDATE`.
6. Compare versions and people counts with the preview; a difference answers 409 `company_changed`.
7. Move the people, write the merged values, move the other's aliases, delete the other row, then add its domain as an alias of the kept company (the guard trigger refuses an alias that is still a company domain).
8. Write `company.merged` with the moved people, dropped field values and dropped raw keys.

Value rule (`people/domain/company-merge.ts`): the kept company's non-empty values stay, and the other's value fills an empty field. Name, LinkedIn page and every company field key follow that rule, archived fields included. Raw data merges with `mergeRaw(other.raw, kept.raw)`. `crm_listed_at` becomes the earlier stamp of the two, or now. A merge touches no `deals` row, because deals follow their contacts.

`deleteCompany` deletes a company no person points at, with its other domains. A company with a lead or a contact answers 409 `company_in_use { contacts, leads }`; the use case is the guard, because `people_company_fk` is SET NULL. A stale `expectedVersion` answers 409 `company_changed`. Audit: `company.deleted`.

#### Contact delete

A contact without an open deal can be deleted (`deleteContact`, `DELETE /api/contacts/[id]`; preview `GET /api/contacts/[id]/delete-preview`). Any member can delete. The transaction sets a 30 s statement timeout and runs in this order:

1. `lockPersonForDelete`: the person's conversations `FOR UPDATE` in id order, their threads `FOR UPDATE` in id order (a message insert needs `FOR KEY SHARE` on its thread, so no reply lands mid-purge), then the person advisory lock. After the first lock the wait drops to 300 ms.
2. The `people` row `FOR UPDATE`. A gone person answers 404, a lead 409 `not_a_contact`.
3. The `contact_policies` row `FOR UPDATE` (people's `lockDoNotContact`).
4. Every deal of the person `FOR UPDATE`, then the person's enrollments `FOR UPDATE` in id order (`lockEnrollmentsOfPeopleTx`), so no send claim lands between the blockers and the purge.
5. Blockers answer 409 `contact_blocked { blockers }`: `open_deals` (named and linked in the dialog), `send_in_flight`, `recent_send` (a campaign send under 24 hours old, which today's mailbox limit counts), `recent_invite` (a LinkedIn invitation under 7 days old, which the weekly cap counts), and `ai_job_running`.
6. The counts must equal the counts the dialog showed, else 409 `counts_changed { counts }`.
7. `keepEmailSuppressed` (people): a person marked do not contact gets a `manual` suppression row, so the address stays Email suppressed. A lead delete applies the same rule (`suppressDoNotContactAddressesTx`).
8. `purgePersonHandling` deletes reply handling, conversations, messages and history events. It turns `miasdr.allow_purge` on and off around its own deletes; `allow-purge-scope.test.ts` fails when another file sets the switch.
9. Closed deals, then the person's enrollments and sends (campaign reports drop those sends).
10. The `contact_policies` row, then the `people` row; notes, tasks and `lead_ccs` go with it.
11. Stamp `crm_listed_at` on the person's company when no contact is left.
12. Audit `person.deleted` with the counts and `suppressionKept`.

`retryOnce` covers 40P01 and 55P03. A statement timeout (57014) answers 409 `try_again` without a retry, since a second run meets the same size. `deals_person_fk` stays RESTRICT as the last guard.

These copies stay after a delete: `audit_log` rows keep the person id; the suppression row keeps the email; messages the person sent into another person's conversation stay there; `inbound_events` payloads keep the raw provider message; other people's `lead_ccs` rows keep the address; `identity_exceptions.identity_value` keeps the address or profile (a `resolved` row may have a null `resolved_person_id` and reads "Resolved to a deleted contact"); `linkedin_connections` keep provider ids; grid rows keep what a table holds. A re-import, a table handoff or a new message brings the person back as a new lead with no history.

#### Copy rules

- `{Name}` is the full name, else the email, else "this contact".
- Each irreversible step names its permanence. A merge, a contact delete and a company delete end in "This cannot be undone."
- A code the client branches on travels as a 409 `ConflictError` with `details.code`. A 422 carries a message the client shows.
- Toasts read "Added {Name}.", "Deleted {Name}.", "{Name} is a contact now." and "Merged {other} into {kept}."
- New strings pass `copy-vocabulary.test.ts`, which reads every user-facing string in the UI, the domain layers and the error messages. Its `RULES` name each retired word and where it may still stand.

## Tables

Code: `src/contexts/grid` (README in `grid/README.md`), pages under `src/app/(app)/tables`, routes under `/api/grid`. Nothing in Tables sends email or LinkedIn messages.

### Limits

`GRID_LIMITS` (`application/limits.ts`) is the one list routes and use cases share.

| Limit | Value |
|---|---|
| JSON body / cell edit body / upload | 256 KB / 5 MB / 5 MB |
| Rows and columns per import | 10,000 and 200; a larger file is refused whole |
| Rows and columns per table, tables per workbook | 50,000 and 200, 100 |
| Cell edits per request | 5,000 cells over at most 1,000 rows |
| Selection and export rows | 50,000 |
| Rows per campaign handoff | 5,000, with at most 20 extra columns as custom lead fields |

### Column keys

- Column keys come from `domain/keys.ts` (`\p{L}\p{N}\p{M}_`, NFC-normalized, at most 60 code points), so Korean, Thai or Hindi headers keep their characters. Tokens normalize to NFC before they match a key.

### Enrichment providers and waterfalls

- Catalog entries are `available` or `catalog_only`. A provider row's `config.adapter` picks the adapter: `http`, `fake`, or a native vendor (`hunter`, `apollo`, `zerobounce`, `millionverifier`, `neverbounce`, `findymail`, `prospeo`, `leadmagic`, `peopledatalabs`). `fake` works only under `GRID_PROVIDER=fake`. Owners and admins manage providers; any member runs columns.
- Each native vendor is a definition in `enrichment/infrastructure/vendors/<vendor>.ts`: it builds its requests, reads its answers and checks its key, with shared helpers in `vendor-kit.ts` for null filling, status errors and `retry-after`. One `VendorAdapter` per definition keeps the stored `config.adapter` value. The domain catalog lists the vendors and their actions; a test keeps the definitions and the catalog one to one. Vendors call fixed hosts. Apollo never asks to reveal personal emails or phone numbers, and People Data Labs is asked for work fields only (`data_include`) at a likelihood of 6.
- Action contracts (`enrichment/domain/enrichment-contracts.ts`): `verify-email`, `find-work-email`, `enrich-person` and `enrich-company` fix the inputs, the outputs and the primary output under that key, so steps of different vendors share a waterfall. A vendor may add outputs and never renames one, because column configs map outputs by key; Hunter keeps `score` beside the contract's `confidence`. A test checks every catalog action against its contract.
- Verification answers map to a status (`valid`, `invalid`, `catch_all`, `unknown`, `disposable`) through a table in each vendor file, and the vendor's word stays in `providerStatus`. Valid, invalid and disposable are a hit. Catch-all and unknown are a miss that keeps its verdict as the answer's primary.
- A provider's key lives in `integration_credentials` with every other saved credential, under an `enrichment` account that `grid_providers.account_id` names and only that provider uses, so one writer, one envelope check and one rotation run cover all of them. Settings, Integrations does not list these accounts. Views carry `hasCredential` only. A save verifies the key first with the vendor's free key-check call and stores nothing on failure; grid's `createEnrichmentVerifier` runs vendor checks and hands every other provider to the integrations verifier. Every request, response and error text passes `redactSecrets`, which also catches percent- and form-encoded copies of a key, before it reaches `grid_cell_runs` or `cell_meta`. Vendors that take the key as a query parameter (MillionVerifier, NeverBounce) record the path alone; each vendor stores only the response fields it reads.
- An answer with `billable: false` (a free no-match, an unbilled unknown verdict) records 0 cents; any other answer without `costCents` costs the provider's price. A new provider row starts with the catalog's `defaultRateLimitPerMin` when the request sets none.
- SSRF guard (`enrichment/domain/enrichment-url-policy.ts`, `enrichment/infrastructure/enrichment-http.ts`): the generic `http` adapter needs its host on `GRID_HTTP_ALLOWED_HOSTS` (empty by default, so none can be created). The base URL must be https with no userinfo, query, fragment, IP literal, encoded slash or dot segment, and an entry without a port allows the default port only. The URL is parsed again before every call. The adapter resolves DNS once, refuses private, loopback, link-local, CGNAT, documentation, multicast and IPv4-embedding IPv6 addresses, and connects to that validated address, so a rebind cannot swap it. Redirects are refused, bodies stop at 1 MB, calls time out at 30 s (`GRID_CALL_TIMEOUT_MS`).
- A waterfall runs its steps in order and the first hit wins. A miss, a permanent error or an unavailable provider moves on; every attempt is one `grid_cell_runs` row. When no step hits, the first miss that carried a verdict fills the cells with outcome `miss`; without one the cell reads "Not found". The dialog offers presets for the shared contracts and, after the first step, only providers with the first step's action. When nothing hit and a step failed transiently or was rate limited, the cell retries and `grid_jobs.provider_state` keeps the steps that missed, the first miss verdict and the cents spent, so nobody pays for a step twice, a paid catch-all survives the retry, and `maxCostCents` counts every try. When the last attempt fails and a verdict was kept, the cell saves that verdict as a miss instead of failing. Queuing the cell again (a run, a cascade, Retry failed) keeps that state; it carries a hash of the input values, and the worker drops it once the row's inputs change. A run with `fresh` (a person's press on one cell) starts over and takes no reused answer. A vendor's 429 uses no attempt for 24 waits (`providerState.waits`), then counts like any transient error, so a vendor that never stops answering 429 cannot hold a cell forever. A rate-limit wait uses no attempt. `maxCostCents` on the column skips a step whose worst case would pass it, and `maxCredits` does the same with vendor credits. A native vendor's found value or verdict is stored on its ledger row (`lookup_key`, a sha256 of provider, action and folded inputs, and `answer`); a cell in the same organization reuses it for `reuseDays` (default 30, 0 off) at no cost, writing a `reused` row that the rate limit does not count. The answer stays in the ledger, so it shares the table's lifetime and no other store holds a copy. `grid_cell_runs.credits` holds the credits each call used (the vendor's own count, else the action's `creditsPerCall` for a billed call, else 0); it is null for Custom HTTP providers.
- The per-provider rate limit counts the provider's `grid_cell_runs` rows in the last 60 s plus an in-process gate. A transient error's `retryAfterMs` becomes the retry delay.

### Runs, worker and kick

- One `grid_jobs` row per cell (`grid_jobs_cell_uq`) stays after the run, so retry finds failed cells. The claim is `FOR UPDATE SKIP LOCKED` on the outer select across organizations, with a 5 minute lease (`GRID_JOB_LEASE_MS`). Every finishing write is fenced by the claim's token (`heldBy`). New work is due a minute in the past because the claim compares `run_after` with the worker clock.
- Run limits: `maxRows` default 1,000, at most 10,000, refused rather than truncated; `firstN` counts rows after the skip rules and scans up to 100,000 rows; optional `maxCostCents` against worst-case provider cost.
- Auto-run cascade caps (`enrichment/domain/enrichment-run-limits.ts`): each edit, paste or finished cell queues at most 100 rows per column and 500 cents of worst-case cost, and only under 2,000 pending cells per organization. A held-back cell keeps its value and gets `{ status: "skipped: cap" }`; `editCells` returns `skippedByCap`.
- An organization runs at most 8 cells at once (`ORG_MAX_RUNNING_CELLS`); the claim orders by position within each organization, so a second organization's single cell runs behind a large run, not after it.
- The worker keeps a slot pool of `GRID_RUN_CONCURRENCY` (default 8, 1 to 16) and refills a slot as a cell finishes, up to 2,000 cells per pass or the tick deadline. Running cells settle before the pass returns.
- `succeedOnce` wraps the save after a paid call. A failed save ends the cell in a terminal `failed` job ("The provider answered and was paid, but the result could not be saved") with the ledger rows recorded, and never retries on its own.
- `kickJob` (`src/platform/jobs/kick.ts`) runs `grid.run` 25 ms after a request queued cells, outside the request, one pass at a time per process, repeating while a pass reports `more`. Without an embedded scheduler the kick does nothing and the tick serves the work.
- Cancel deletes queued jobs and writes a `cancelled` ledger row each; a running call finishes. Retry re-queues `failed` jobs only.

### AI columns and output sanitizing

- AI columns use the organization's configured language model through `grid/infrastructure/grid-ai.ts` with structured output. Each cell value sits in a nonce-fenced block and the column instruction is fenced as operator guidance.
- Output types: text, number, boolean, email, url, date and json. The model answers text, and `ai-output-coerce.ts` checks each answer before the write. A rejected answer becomes that cell's error and keeps its earlier value; the job succeeds, so the paid call never repeats.
- `domain/output-sanitize.ts` cleans every provider and AI write and every ledger row: it removes `\u0000`, lone surrogates and control characters other than tab and newline, turns CRLF into a newline, caps strings at 20,000 characters, keys at 200, arrays and objects at 1,000 entries and depth at 12, and nulls numbers JSON cannot hold.
- Runner columns are not created from raw JSON. `createColumn` accepts static types; the enrichment module creates the rest through its own endpoints.

### Views and pins

- `grid_tables.view` is the default every member starts from. A member's `hiddenColumns`, `pinnedColumns`, `sorts` and `filters` live in `grid_user_views` and replace the default per key, an empty value included. A key the member never stored follows the default.
- `PUT .../view` takes the whole effective view and stores only the keys that differ (`personalOverride`). Only an owner or admin can PATCH the default (403 otherwise); saving it deletes the admin's own row.
- At most 3 pins (`MAX_PINNED_COLUMNS`). Phone width ignores pins. Both layers are sanitized against the current columns on read.
- A muted filter condition stays saved and filters nothing; the client and the SQL share `isConditionActive`. A number filter value parses with the cell parser, and a stored filter that no longer parses reads as inactive.

### Edit pipeline and conflicts

- `grid_rows.version` comes from `grid_row_version_seq` and changes on every write. A cell edit may carry `expectedVersion`; a stale one throws `RowConflictError` (409 with the current rows) and the batch writes nothing. Edits without it win.
- The client never replaces a row with a lower version. The changes feed and edit, undo and paste responses go through `mergeRows`; a full table load goes through `mergeLoaded`, where the page decides which rows show and in what order and a loaded row with a newer version stays; a 409 moves a row to a newer version and leaves a newer cached row alone (`applyConflictRows`). A reload of the same result set asks for as many rows as the grid holds, up to 1,000 (`KEEP_CAP`); a search load asks for the first page. `loadMore` waits while a load is on its way, failed or not, and drops its answer when a load started after it.
- Every request about the open table waits for the queued cell edits to land, so the server reads and writes the cells the person sees: column changes (type, options, text to columns, delete), runs and their estimates, previews, imports, pushes, exports, cell details and table duplicates. Components send them through `cellRequest` (`useCellRequest`, provided by `TableWorkspace`) or a `useGridTable` method; the methods that change rows (add, delete, dedupe, move and duplicate a column, run cells, retry failed, add an output) reload after. One helper (`whenSettled`) settles the queue for all of them, paste and undo included; with the conflict dialog open none of them goes out and the answer is "Resolve the edit conflict first.". A save that gets no answer or a server error keeps its edits: they stay on screen, the next poll sends them again against the row version they were made on, requests about the table wait, and the browser asks before the page closes. A save the server refuses (a 4xx) drops only the cells of that request. Stop goes out at once, because waiting would keep a paid run going. `src/architecture/grid-cell-requests.test.ts` fails on a Tables file that imports `gridRequest` or `callApi` or calls `fetch`, outside the hook and a short list of organization and workbook requests. A row delete marks its rows as deleting for the whole delete: their queued edits, those typed during it too, stay on screen and no save sends them; afterwards the edits and undo cells of the rows the server deleted go and the rest are sent. Dedupe answers up to 1,000 removed ids, so the client drops theirs too; when it cut the list short (`truncated`), the client drops the table's queued edits and undo steps whole.
- Undo is a server compare-and-set: the cells PATCH takes a per-cell `expected` value checked under the row lock and answers `{ applied, skipped }`. `undo: true` starts no paid auto-run and marks the runner columns that read the restored cells stale. The client stack holds 100 actions and 50,000 cells.
- Paste (`POST .../paste`) is one transaction: it locks the table, adds up to 1,000 rows and 100 columns, writes up to 5,000 cells and notifies dependents. Rows and columns grow only while the view shows the whole table in table order.
- Copy, cut and CSV export prefix text that starts with `=`, `+`, `-`, `@`, tab or CR with an apostrophe, and paste and import remove it, so a round trip is lossless.
- The changes feed cursor is `version:watermark:after:next`. Each round re-reads rows written by any transaction that was still running when the last round began (row `xmin` against `pg_snapshot_xmin`), so a late commit is never missed. Row deletes are invisible to the cursor, so `changes` returns the row `total` and a client reloads when it drops.
- Lock order: workbooks in id order, then the table, then rows, then columns.

### Import, export and hand-off

- XLSX uploads use the leads importer's hardened parser with a 1-based `sheet`; an empty sheet raises `SheetContentError` so the picker stays. A fresh table's starter column takes the key of the first imported header.
- Export follows the member's merged view with `useView`; `rowIds` wins. The 50,000-row limit counts filtered rows.
- Push to campaign (`pushToCampaign`, `infrastructure/campaign-handoff.ts`) runs in one transaction: it filters rows by a valid address for the campaign's channel and by a suppression that blocks that channel, imports them through `importLeads`, matches people back by email and slug, then drops duplicates and whoever `readEnrollBlocks` blocks, each with its row of `ENROLL_BLOCK_REASONS` ("Is a contact"), before `enrollPickedTx`. A new campaign is an email draft. Nothing sends: the campaign keeps its state. A push to a new campaign where every row drops rolls back the imported leads too.
- A table with a verify-email column gates the push on it (`domain/verified-push.ts`). The dialog ticks "Only push addresses marked Valid" when a verification checked the mapped Email column, maps Email to that column (else to a found work email over the imported one), and shows the verdict counts from a preview (`preview: true`). `verifiedBy` lets valid, and optionally catch-all or unknown, through; every other row, unverified ones included, is skipped with its verdict as the reason. The server refuses a gate whose verification checked another column than the mapped Email.

## Jobs and data retention

### Tick and registry

- One entry point, `runTick` (`src/platform/jobs/tick.ts`), runs every registered job once inside a 50 s budget. A job past the deadline reports `more: true`; a throwing job is reported and the others still run.
- `registeredJobs()` (`src/composition/job-registry.ts`) is the composition point: email, LinkedIn, conversations (AI and reply reconcile), follow-ups, grid, the maintenance jobs `platform.daily-rollover` and `platform.history-prune`, then Mia.
- Self-hosting runs `startEmbeddedScheduler` every 60 s with `EMBEDDED_SCHEDULER` on (default). Ticks never overlap in one process. External schedulers call `GET` or `POST /api/jobs/tick` with `Authorization: Bearer $CRON_SECRET`, compared in constant time; Vercel Cron sends GET.
- Every job claims its own work (`SKIP LOCKED`, a lease or a slot), so overlapping callers across processes are safe.

### Slot claims and leases

- `claimSlot(job, slotKey, { organizationId, leaseMs })` (`slots.ts`) inserts `(job, slot, organization)` into `job_runs` with a lease (default 5 minutes). On conflict it takes the row over only when the row is not `succeeded` and its lease has expired.
- `finishSlot` with `retryAfterMs` (default 5 minutes, 0 means the next tick) reopens a failed slot later. `finishSlot` is fenced by the claim's token and `started_at` (`heldSince`), so a displaced owner changes nothing.
- Slot users: `history-prune` (one per UTC day), the rollover steps, `linkedin-sync` (one per organization and hour) and manual LinkedIn job runs.

### Daily rollover

- `platform.daily-rollover` claims `daily-rollover:<org>:<step>:<yyyy-mm-dd>` per organization and step, where the day is the local date in the organization's zone. Tenancy's `organizationTimeZones` answers it by the rule every reader follows (a valid `general.timeZone`, then `organizations.timezone`, then UTC), and `src/composition/job-registry.ts` passes it to the job, so platform reads no context table. A DST day of 23 or 25 hours stays one day. A step that fails or runs out of budget retries alone after 5 minutes. One query reads the finished claims, so a finished organization costs nothing more.
- Steps register in `src/composition/rollover-registry.ts` and must be idempotent. The one step, `backfill-linkedin-urls`, fills `people.linkedin_url` from the slug where it is missing.
- No step resets a counter: the email daily limit counts today's `sends` rows, LinkedIn invitation caps are `sends` windows, `limit_reached_until` is a timestamp, and `search_leads_today` restarts on its own through `search_day` (UTC). A reset in the organization's zone would restart it mid UTC day and double the budget.

### History pruning and retention

`platform.history-prune` claims one slot per UTC day and deletes in batches of 1,000 with `FOR UPDATE SKIP LOCKED`, at most 20 batches per table per tick. A run cut short marks its slot failed with no delay and continues on the next tick. The tick detail lists rows deleted per table.

| Deleted | After | Env |
|---|---|---|
| `job_runs` started earlier, except a live `running` row | 30 days | `RETENTION_JOB_RUNS_DAYS` |
| `inbound_events` with status `done` or `skipped` | 30 days | `RETENTION_INBOUND_EVENTS_DAYS` |
| `inbound_events` with status `failed` (dead letters) | 90 days | `RETENTION_INBOUND_FAILED_DAYS` |
| `ai_jobs` with status `succeeded` | 30 days | `RETENTION_AI_JOBS_DAYS` |
| `mcp_tool_calls` | 90 days | `RETENTION_MCP_TOOL_CALLS_DAYS` |
| `mia_runs` that ended, and `mia_suggestions` a person decided | 30 days | `RETENTION_MIA_RUNS_DAYS` |
| `mia_messages`, and `mia_threads` with no message left | 90 days | `RETENTION_MIA_MESSAGES_DAYS` |
| `mcp_agent_usage` and `mia_usage_daily` | 7 days | none |
| `sessions`, `verifications`, `oauth_refresh_tokens` and `oauth_client_assertions` past expiry | 1 day | none |

Each variable takes whole days of at least 1. Better Auth deletes an expired row only when it reads it, so abandoned rows pile up without the prune. The prune never touches sends, messages, enrollments, suppression, people, pending or processing events, failed or queued AI jobs, or grid jobs and ledger rows. `events`, `audit_log` and `messages` are append-only by trigger.

### Failure log

- `tickObserver` (`observe.ts`) serves both the embedded scheduler and the cron route. It logs one `[jobs]` JSON line per failing job per tick: a thrown error, or a `detail` key the job names in `Job.failureKeys` with a count above zero. A repeat of the same failure logs once, then at most every 10 minutes with the skipped count. A tick of 30 s or more logs `tick.slow`; a job that runs clean again logs `job.recovered`.
- `recordTickFailure` (`failure-log.ts`) upserts one `job_runs` row per job and error signature (digits and ids removed), job name `tick:<job>`, no organization, with the count in the error text. A failed write logs a warning and never stops the scheduler.
- `/settings/jobs` (owner or admin) shows Background job failures, Recent runs (slot claims and manual runs) and AI jobs, including Skipped AI jobs.

### AI requeue

- `ai_jobs.payload.failureKind` is `transient` (provider or network), `lease` (the worker died on the last attempt), `shape` (wrong answer form on every attempt) or `permanent` (rejected key, refusal, empty taxonomy).
- The sweep at the start of `conversations.ai` requeues `transient` and `lease` failures, and failures without a kind, once `failed_at + 15 min * 2^autoRequeues` (capped at 6 hours) has passed and `autoRequeues` is below `payload.requeueCeiling` (default 5). It skips an organization with no AI key, and writes `ai_jobs.auto_requeued` per organization.
- Owners and admins requeue one job (`POST /api/jobs/ai/[id]/requeue`) or every failure since a time (`POST /api/jobs/ai/requeue`, 500 per call). A requeue moves only rows that are `failed` now, or `skipped` with `skipReason` `daily_cap`: status `queued`, attempts 0, due now, the automatic counter reset. A classification job also loses its `failed` classification row, which would otherwise hold the slot and make the retried result stale. A second click changes nothing; an unknown or foreign id answers 404. Each manual requeue writes `ai_jobs.requeued` with the actor.
