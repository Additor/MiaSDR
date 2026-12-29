<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Working in this repository

- Check your work with `pnpm verify`: types, lint, schema drift and every test, against a throwaway Postgres in Docker. A path limits the tests while you work: name the whole context and the rules (`pnpm verify src/contexts/grid src/architecture`), and run it without a path before you finish. `pnpm test:unit` skips the integration tests, so a pass there does not prove database code.
- [docs/feature-map.md](docs/feature-map.md) says which pages, use cases and browser specs belong to a feature. After a screen changes, run its specs: `pnpm e2e -- 35-deals`.
- [CONTRIBUTING.md](CONTRIBUTING.md) says where code goes, [docs/decisions.md](docs/decisions.md) why it works the way it does, and [DESIGN.md](DESIGN.md) how screens look.
- Before you copy a pattern, look for the helper that owns it: `usePolling`, `usePageRefresh` and `useLoad` for timers and loading, `runApiAction` for a change, `rowsOf` for raw query rows, `heldBy` for ending a queue claim, `processGlobal` for a singleton, `env()` for a variable, `sameSecret` for a secret, `advisoryLockTx` for a lock, `sqlName` for a name in raw SQL, `latestCall` for a search, `orderedSaves` for a value saved on each click, `isUuid`, `likeContains`, `countOf`, `nounFor` and `errorText` for text, `must` for a value that has to be there.
- A failing rule names the way out in its message. Follow it. Do not add an `eslint-disable`, a cast or an allow-list entry to get past it; when one is right, write the reason next to it. Allow-lists only shrink.
- A comment says why. When a rule can be a type, a lint rule or a test, write that instead of a comment.
