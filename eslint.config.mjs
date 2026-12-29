import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import { localRules } from "./eslint.local-rules.mjs";

/*
 * A later block that sets a rule replaces the options of an earlier one; ESLint merges nothing. So each block below lists
 * every restriction its files are under, from these constants. `src/architecture/lint-rules.test.ts` holds them to it.
 */

const TESTS = ["**/__tests__/**", "**/*.{test,spec}.{ts,tsx}"];

/* Imports. */

// Only the UI kit imports Base UI, so every popup takes its placement from popup.ts.
const BASE_UI = { group: ["@base-ui/*"], message: "Import the primitive from @/components/ui." };
const UI_TIER = { group: ["@/app/**", "@/components/**"], message: "Contexts and platform sit below the UI. Move what both need down (a rule to domain/, a helper to src/shared) instead of importing upward." };
const DATABASE_IN_UI = {
  group: ["drizzle-orm", "drizzle-orm/*", "postgres", "@/platform/db/*", "!@/platform/db/ping", "!@/platform/db/migration-status"],
  allowTypeImports: true,
  message: "Pages and routes hold no queries. Add the read to the context that owns the table, or to src/read-models when it joins several, and call it through the context's composition file. That is also where the organization filter is applied and tested.",
};
const DOMAIN_PURE = { group: ["**/infrastructure/**", "**/application/**", "next", "next/*", "react", "react-dom", "react-dom/*", "drizzle-orm*", "postgres", "node:process", "process", "@/platform/**", "@/composition/**", "@/read-models/**", "**/shared/env", "**/shared/outbound-pause"], message: "domain/ must stay pure. Pass the value in as an argument, or move the code to application/ behind a port." };
// A test may read a file, for example to compare a rule with a migration.
const DOMAIN_FILES = { group: ["node:fs", "node:fs/*", "fs", "fs/*", "node:child_process", "child_process", "node:http*", "node:net"], message: "domain/ reads no file and opens no connection. Take the content as an argument." };
const DOMAIN_CHANCE = { group: ["node:crypto", "crypto"], importNames: ["randomUUID", "randomBytes", "randomInt", "getRandomValues", "webcrypto", "default"], message: "domain/ makes no random values. Take the id or token as an argument." };
const APPLICATION_PORTS = { group: ["**/infrastructure/**", "next", "next/*", "drizzle-orm*", "postgres", "@/composition/**"], message: "application/ depends on ports, not infrastructure. Declare the port here, implement it in infrastructure/ and wire it in the composition file." };
// Platform types (DbHandle, Job, SlotPort) are ports. Runtime platform code opens the database, except the driver-free error helpers.
const APPLICATION_PLATFORM = { group: ["@/platform/db/*", "!@/platform/db/errors", "@/platform/jobs/*", "!@/platform/jobs/local-day"], allowTypeImports: true, message: "application/ takes the database and job slots through ports; import platform types only (or @/platform/db/errors)." };

const imports = (...patterns) => ["error", { patterns }];

/* Syntax. */

const DOUBLE_CAST = {
  selector: "TSAsExpression > TSAsExpression[typeAnnotation.type='TSUnknownKeyword']",
  message: "A cast through `unknown` turns the type check off. Rows of a raw query: `rowsOf<T>()` from @/platform/db/sql-values. A process-wide singleton: `processGlobal()` from @/shared/process-global. Anything else: fix the type, or parse the value with Zod.",
};
const NEVER_CAST = { selector: "TSAsExpression[typeAnnotation.type='TSNeverKeyword']", message: "`as never` passes anything anywhere. Fix the parameter's type, or narrow the value first." };
const SERVER_ACTION = {
  selector: "ExpressionStatement[directive='use server']",
  message: "A server action is a public endpoint outside the route matrix, `withActor` and the request checks. Add a route handler under src/app/api and call it with `callApi`.",
};
const DAY_AND_ZONE = {
  selector: ":matches(Literal[value=86400000], NewExpression[callee.object.name='Intl'][callee.property.name='DateTimeFormat'], CallExpression[callee.object.name='Intl'][callee.property.name='DateTimeFormat'][arguments.length>0], CallExpression[callee.property.name=/^toLocale(Date|Time)String$/])",
  message: "One module owns each. A day in milliseconds: `DAY_MS` from @/shared/utc-day. The clock or the calendar day of a zone: @/shared/time-zone. A date for people to read: @/shared/format-time.",
};
const RAW_FETCH = {
  selector: ":matches(CallExpression[callee.name='fetch'], LogicalExpression > Identifier[name='fetch'], VariableDeclarator > Identifier.init[name='fetch'], MemberExpression[object.name='globalThis'][property.name='fetch'])",
  message: "A raw fetch follows redirects and reaches private addresses. A URL a person or a model gave: `safeRequestBytes` from @/platform/safe-http. A provider: its adapter (FETCH_ADAPTERS in eslint.config.mjs), which sets the timeout and reads the three outcomes.",
};

const COPIED_HELPERS = [
  {
    selector: ":matches(Literal[regex.pattern=/\\[0-9a-f\\]\\{8\\}-/i], Literal[value=/\\[0-9a-f\\]\\{8\\}-/i], TemplateElement[value.raw=/\\[0-9a-f\\]\\{8\\}-/i])",
    message: "Test an id with `isUuid` from @/shared/uuid. A longer pattern that holds one takes `UUID_PATTERN` from there.",
  },
  {
    selector: "Literal[regex.pattern=/^\\[(?=.*%)(?=.*_)[%_\\\\]+\\]$/]",
    message: "Search for text with `likeContains` from @/shared/like, which escapes the wildcards.",
  },
  {
    selector: ":matches(CallExpression[callee.name=/^(i?like|notI?[lL]ike)$/] > TemplateLiteral.arguments, TemplateLiteral[expressions.length=1][quasis.0.value.raw='%'][quasis.1.value.raw='%'])",
    message: "A `%` or `_` in the text matches everything. Search with `likeContains` from @/shared/like, which escapes them.",
  },
  {
    selector: "CallExpression[callee.property.name='toLocaleString'][arguments.length<2]",
    message: "Print a number with `formatCount` from @/shared/format-number and a date with @/shared/format-time. Both read the same on the server and in the browser.",
  },
  {
    selector: "CallExpression[callee.object.name='JSON'][callee.property.name='parse'] > CallExpression.arguments[callee.object.name='JSON'][callee.property.name='stringify']",
    message: "`toJson` from @/shared/json does this and types the dates as strings. To copy a value: `structuredClone`.",
  },
];
/** In UI code an error is an API answer, whose message is written for a person. On the server it can be a failed query. */
const ERROR_MESSAGE = {
  selector: ":matches(ConditionalExpression[test.operator='instanceof'][test.right.name='Error'][consequent.type='MemberExpression'][consequent.property.name='message'], IfStatement[test.operator='instanceof'][test.right.name='Error'] ReturnStatement > MemberExpression[property.name='message'], LogicalExpression[left.operator='instanceof'][left.right.name='Error'] > MemberExpression.right[property.name='message'], MemberExpression[property.name='message'] > TSAsExpression[typeAnnotation.typeName.name='Error'])",
  message: "The message of a failed query holds the statement and its values. Use `errorText` from @/shared/error-text.",
};

const IMPURE = "domain/ is pure, so its tests need no clock and no stubs. Take the value as an argument (`now: Date`, `random: () => number`) and let application/ read it.";
const CLOCK_AND_CHANCE = [
  "NewExpression[callee.name='Date'][arguments.length=0]",
  "CallExpression[callee.name='Date']",
  "CallExpression[callee.object.name='Date'][callee.property.name='now']",
  "MemberExpression[object.name='Math'][property.name='random']",
  "CallExpression[callee.property.name='randomUUID']",
].map((selector) => ({ selector, message: IMPURE }));
const DOMAIN_GLOBALS = ["process", "fetch", "performance", "crypto", "globalThis", "window", "document", "localStorage", "console", "setTimeout", "setInterval"].map((name) => ({ name, message: IMPURE }));

const TIMER_NAMES = "/^(setTimeout|setInterval|requestAnimationFrame|requestIdleCallback|queueMicrotask)$/";
const UI_TIMERS = {
  selector: `:matches(Identifier[name=${TIMER_NAMES}], MemberExpression > Literal[value=${TIMER_NAMES}])`,
  message: "Timers in a component leak, overlap and run in hidden tabs. Read again and again: `usePolling` or `usePageRefresh` from @/app/_lib/use-polling. Load data, or wait for typing to stop: `useLoad` from @/app/_lib/use-load. Focus what the new state shows: `useAfterRender` from @/app/_lib/use-after-render.",
};
const UI_EVENTS = {
  selector: ":matches(NewExpression[callee.name=/^(CustomEvent|Event)$/], CallExpression[callee.property.name='dispatchEvent'], CallExpression[callee.name='dispatchEvent'])",
  message: "A window event has no type and no owner. Lift the state to a shared parent, or declare a `pageChannel` from @/app/_lib/page-channel next to the component that listens.",
};
/** `useEffect(...)` and `React.useEffect(...)`. */
const EFFECT = "CallExpression:matches([callee.name=/^use(Layout|Insertion)?Effect$/], [callee.property.name=/^use(Layout|Insertion)?Effect$/])";
const EFFECT_REQUEST = {
  selector: `${EFFECT} :matches(CallExpression[callee.name=/^(fetch|callApi|gridRequest|cellRequest|runApiAction|convertPreview)$/], CallExpression[callee.object.name='authClient'])`,
  message: "A request in an effect shows a late answer over a newer one and drops its error. Load with `useLoad` from @/app/_lib/use-load, which cancels, orders and reports. A change belongs in the handler of the click that asks for it.",
};
/** `no-floating-promises` makes every promise awaited, chained or marked `void`, so these are all the ways one starts in an effect. */
const EFFECT_PROMISE = {
  selector: `${EFFECT} :matches(AwaitExpression, ArrowFunctionExpression[async=true], FunctionExpression[async=true], UnaryExpression[operator='void'] > CallExpression, CallExpression[callee.property.name=/^(then|catch|finally)$/])`,
  message: EFFECT_REQUEST.message,
};
const inEffectWithout = (start, end) => `${EFFECT}:has(${start}):not(:has(${end}):has(> :function:has(> BlockStatement:has(> ReturnStatement[argument]))))`;
/** What an effect opens, and the call that closes it. */
const EFFECT_CLEANUP = [
  ["CallExpression[callee.property.name='addEventListener']", "Identifier[name=/^(removeEventListener|abort)$/]"],
  [":matches(CallExpression[callee.property.name='observe'], NewExpression[callee.name=/Observer$/])", "Identifier[name=/^(disconnect|unobserve)$/]"],
  ["NewExpression[callee.name=/^(EventSource|WebSocket|BroadcastChannel|Worker)$/]", "Identifier[name=/^(close|terminate)$/]"],
].map(([start, end]) => ({ start, end }));
const LEAK = "An effect that listens or observes and does not stop keeps running after the component is gone, once more for each mount. Return the cleanup from the effect: `return () => window.removeEventListener(\"keydown\", onKey)`, `return () => observer.disconnect()`, `return channel.listen(onMessage)`.";
const EFFECT_LEAKS = [
  ...EFFECT_CLEANUP.map(({ start, end }) => ({ selector: inEffectWithout(start, end), message: LEAK })),
  { selector: `${EFFECT} > :function > BlockStatement > ExpressionStatement > CallExpression:matches([callee.property.name=/^(listen|subscribe)$/], [callee.name=/^(listen|subscribe)$/])`, message: LEAK },
];
const UI_DIALOG = {
  selector: "CallExpression[callee.object.name=/^(window|globalThis)$/][callee.property.name=/^(alert|confirm|prompt)$/]",
  message: "The browser's own dialogs sit outside the design. Ask with `ConfirmDialog` from @/components/shell/confirm-dialog, tell with `toast` from sonner.",
};
const UI_DIALOG_GLOBALS = ["alert", "confirm", "prompt"].map((name) => ({ name, message: UI_DIALOG.message }));
const ERROR_WORDS = {
  selector: ":matches(BinaryExpression[operator=/^[!=]==?$/]:has(> MemberExpression[property.name=/^(error|message)$/]):has(> :matches(Literal[value=/./], TemplateLiteral)), CallExpression[callee.object.property.name=/^(error|message)$/][callee.property.name=/^(includes|startsWith|endsWith|match)$/])",
  message: "The words of an error change; its code does not. Branch on `result.code` (src/app/_lib/api-errors.ts), or on a field of its own.",
};
const EFFECT_EVERY_RENDER = {
  selector: `${EFFECT}[arguments.length=1]`,
  message: "An effect with no dependency list runs after every render. To read the latest props or state in a listener, use `useEffectEvent`; otherwise list what the effect depends on.",
};
const UI_RANDOM_ID = {
  selector: ":matches(Identifier[name='randomUUID'], Literal[value='randomUUID'])",
  message: "`crypto.randomUUID` is missing on a page served over plain HTTP, which a self-hosted install can be. Use `randomId` from @/app/_lib/random-id.",
};

const RAW_ENV = {
  selector: ":matches(MemberExpression[object.name='process'][property.name='env'], MemberExpression[object.name='process'][property.value='env'], VariableDeclarator[init.name='process'], ImportDeclaration[source.value=/^(node:)?process$/])",
  message: "`env()` from @/shared/env checks and types every variable. Add yours to its schema and read it from there. The files that must run before that check are ENV_READERS in eslint.config.mjs.",
};
const CONSTANT_TIME = {
  selector: "ImportSpecifier[imported.name='timingSafeEqual']",
  message: "Compare a secret with `sameSecret` from @/shared/same-secret.",
};
const SECRET_NAME = "/(secret|signature|password|apikey|hmac|token|hash)$/i";
/** Names that end like a secret and hold none: the digest of what a preview showed or of the profile a fit was checked against, and a merge field. */
const PUBLIC_TOKEN = "/^(actionToken|readToken|bodyReadToken|shownHash|profileHash)$/";
const SECRET_COMPARED = {
  selector: `BinaryExpression[operator=/^[!=]==?$/]:has(> :matches(Identifier[name=${SECRET_NAME}], MemberExpression[property.name=${SECRET_NAME}], CallExpression[arguments.0.value=/^(authorization|x-.*(secret|signature|token))$/i])):not(:has(> :matches(Literal, Identifier[name='undefined'], UnaryExpression))):not(:has(Identifier[name=${PUBLIC_TOKEN}]))`,
  message: "`===` on a secret answers sooner the earlier it differs. Compare with `sameSecret` from @/shared/same-secret.",
};
/** Calls that leave the statements the scans of src/architecture read. */
const DRIVER_ESCAPE = {
  selector: "MemberExpression[property.name=/^\\$(count|client)$/]",
  message: "The organization and status scans read `select`, `insert`, `update`, `delete` and `sql`. Count with `select({ n: count() })` and run raw SQL with `db.execute`.",
};

const RAW_SQL_TEXT = {
  selector: ":matches(MemberExpression[object.name=/sql$/i][property.name='raw'], CallExpression[callee.property.name='unsafe'])",
  message: "Text put into a statement as it is can carry someone's input. A value goes in as `${value}`, a list with `sqlValues` or `uuidList`, the name of a table or column with `sqlName`, all from @/platform/db/sql-values.",
};
const ADVISORY_LOCK = {
  selector: ":matches(TemplateElement[value.raw=/pg_(try_)?advisory/], Literal[value=/pg_(try_)?advisory/])",
  message: "Two features that pick the same key block each other. Name the lock in `lockKeys` and take it with `advisoryLockTx`, both from @/platform/db/advisory-locks. The locks of a person: @/platform/db/person-locks.",
};
const TX_HANDLE = {
  selector: "Identifier[name='tx'] > TSTypeAnnotation > TSTypeReference[typeName.name='DbHandle']",
  message: "A `DbHandle` also takes the pool, where each statement commits alone. Type a transaction as `DbTx` from @/platform/db/client. A function that works with either names its parameter `handle`.",
};
const UNTYPED_ROWS = {
  selector: ":matches(CallExpression[callee.name='rowsOf'] > TSTypeParameterInstantiation > TSTypeReference[typeName.name='Record'][typeArguments.params.0.type='TSStringKeyword'], TSAsExpression > AwaitExpression > CallExpression[callee.property.name='execute'])",
  message: "Name the columns the statement selects: `rowsOf<{ id: string; total: number }>(await db.execute(sql`…`))`. A record of unknowns only moves the casts to each reader.",
};

const E2E_WAITS = [
  { selector: ":matches(Literal[value='networkidle'], CallExpression[callee.property.name='waitForTimeout'])", message: "A wait for time or a quiet network is slow when it works and flaky when it does not. Expect the control or the text the reader waits for: `await expect(page.getByRole(…)).toBeVisible()`." },
  { selector: "Property[key.name='force'][value.value=true]", message: "`force: true` clicks what a person cannot. Bring the page to the state where the control is free, or fix what covers it." },
];

const EVERYWHERE = [DOUBLE_CAST, NEVER_CAST, SERVER_ACTION, CONSTANT_TIME, ...COPIED_HELPERS];
const EFFECTS = [EFFECT_REQUEST, EFFECT_PROMISE, EFFECT_EVERY_RENDER, ...EFFECT_LEAKS];
const UI = [...EVERYWHERE, RAW_ENV, DAY_AND_ZONE, UI_EVENTS, UI_DIALOG, ERROR_WORDS, ...EFFECTS];
const SERVER = [...EVERYWHERE, RAW_ENV, DAY_AND_ZONE, RAW_FETCH, ERROR_MESSAGE, SECRET_COMPARED, DRIVER_ESCAPE, RAW_SQL_TEXT, ADVISORY_LOCK, TX_HANDLE, UNTYPED_ROWS];

/** The helpers of src/shared the messages above name. Each is the one place its pattern may stand. */
const SHARED_HELPERS = ["src/shared/uuid.ts", "src/shared/like.ts", "src/shared/same-secret.ts", "src/shared/format-number.ts", "src/shared/json.ts"];
/** The modules of src/platform/db that own what the rules keep out of every other file. */
const DB_HELPERS = [
  { files: ["src/platform/db/sql-values.ts"], owns: RAW_SQL_TEXT },
  { files: ["src/platform/db/{advisory-locks,person-locks,migrate}.ts"], owns: ADVISORY_LOCK },
];
/** Files that read the environment before `env()` can check it, or on purpose without it. src/shared holds `env()` itself and the switches that must work with a broken environment. */
const ENV_READERS = ["src/instrumentation.ts", "src/platform/db/startup-check.ts", "src/platform/jobs/cron-secret.ts"];

/** The modules that talk to a provider or check an address themselves. Each takes a `fetch` option for its tests and sets a timeout. */
const FETCH_ADAPTERS = [
  "src/platform/safe-http/**",
  "src/platform/credentials/key-check.ts",
  "src/contexts/ai/infrastructure/openai-chat-model.ts",
  "src/contexts/identity/infrastructure/auth-email.ts",
  "src/contexts/integrations/infrastructure/ai-model-catalog.ts",
  "src/contexts/outreach/email/infrastructure/gmail-mailbox-provider.ts",
  "src/contexts/outreach/linkedin/infrastructure/vendors/**",
];

const syntax = (...restrictions) => ["error", ...restrictions];
const without = (rules, ...left) => rules.filter((rule) => !left.includes(rule));

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".next-*/**",
    // The e2e runner's builds, logs and Playwright output.
    "e2e/.run/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Local agent and design-tool state, ignored by git as well.
    ".claude/**",
    ".impeccable/**",
  ]),
  { linterOptions: { reportUnusedDisableDirectives: "error" } },
  // The README image script is a plain CommonJS file run by Node.
  {
    files: ["docs/images/*.cjs"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  { files: ["src/**/*.{ts,tsx}"], rules: { "react-hooks/exhaustive-deps": "error" } },
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: [...TESTS, "src/test-support/**"],
    plugins: { local: localRules },
    rules: { "local/day-ms": "error", "local/counted-noun": "error" },
  },
  { files: ["src/shared/{utc-day,format-number}.ts"], plugins: { local: localRules }, rules: { "local/day-ms": "off", "local/counted-noun": "off" } },
  // A module past 700 lines of code gets split by use case. shadcn primitives and test doubles stay out.
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/components/ui/**", "src/test-support/**", ...TESTS],
    rules: { "max-lines": ["error", { max: 700, skipBlankLines: true, skipComments: true }] },
  },
  // Rules that need types: a promise nobody waits for loses its error, and a new union member must reach every switch.
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: [...TESTS, "src/test-support/**"],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
      "@typescript-eslint/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: true }],
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
      "@typescript-eslint/no-deprecated": "error",
      // `!` turns the check off. Narrow the value, or say what must be there with `must` from @/shared/must.
      "@typescript-eslint/no-non-null-assertion": "error",
      "no-restricted-syntax": syntax(...EVERYWHERE, RAW_ENV, DAY_AND_ZONE),
    },
  },
  { files: ["src/**/*.{ts,tsx}"], ignores: ["src/components/ui/**"], rules: { "no-restricted-imports": imports(BASE_UI) } },
  {
    files: ["src/app/**/*.{ts,tsx}", "src/components/**/*.{ts,tsx}"],
    // The fake provider's route seeds rows a real sign-up or connect writes, and answers only in a test build.
    ignores: ["src/components/ui/**", "src/app/api/webhooks/dev-fakes/route.ts", ...TESTS],
    rules: { "no-restricted-imports": imports(BASE_UI, DATABASE_IN_UI) },
  },
  { files: ["src/contexts/**", "src/platform/**"], ignores: TESTS, rules: { "no-restricted-imports": imports(BASE_UI, UI_TIER) } },
  // src/shared owns the clock and calendar helpers the others use.
  { files: ["src/shared/**"], ignores: TESTS, rules: { "no-restricted-syntax": syntax(...EVERYWHERE, RAW_FETCH, ERROR_MESSAGE, SECRET_COMPARED) } },
  { files: SHARED_HELPERS, rules: { "no-restricted-syntax": syntax(DOUBLE_CAST, NEVER_CAST, SERVER_ACTION, RAW_FETCH, ERROR_MESSAGE, SECRET_COMPARED) } },
  { files: ["src/contexts/**", "src/platform/**", "src/composition/**", "src/read-models/**"], ignores: [...FETCH_ADAPTERS, ...TESTS], rules: { "no-restricted-syntax": syntax(...SERVER) } },
  { files: FETCH_ADAPTERS, ignores: TESTS, rules: { "no-restricted-syntax": syntax(...without(SERVER, RAW_FETCH)) } },
  { files: ["src/app/**/*.{ts,tsx}", "src/components/**/*.{ts,tsx}"], ignores: TESTS, rules: { "no-restricted-syntax": syntax(...UI, UI_TIMERS, UI_RANDOM_ID), "no-restricted-globals": ["error", ...UI_DIALOG_GLOBALS] } },
  // Route handlers run on the server, where `randomUUID` always exists.
  { files: ["src/app/api/**"], ignores: TESTS, rules: { "no-restricted-syntax": syntax(...new Set([...UI, ...SERVER]), UI_TIMERS) } },
  // A spec waits for what the reader sees. The support module waits out a rate limit, which nothing on the page shows.
  {
    files: ["e2e/**/*.ts"],
    ignores: ["e2e/support/**"],
    rules: { "no-restricted-syntax": syntax(...E2E_WAITS) },
  },
  // The helpers the messages above name: the one place in the UI that starts a timer, and the one that makes a random id.
  { files: ["src/app/_lib/{polling,use-load,use-after-render}.ts"], rules: { "no-restricted-syntax": syntax(...without(UI, EFFECT_PROMISE), UI_RANDOM_ID) } },
  { files: ["src/app/_lib/random-id.ts"], rules: { "no-restricted-syntax": syntax(...UI, UI_TIMERS) } },
  ...DB_HELPERS.map(({ files, owns }) => ({ files, rules: { "no-restricted-syntax": syntax(...without(SERVER, owns)) } })),
  { files: ENV_READERS, rules: { "no-restricted-syntax": syntax(...without(SERVER, RAW_ENV)) } },
  // DDD dependency direction: domain is pure, application never touches infrastructure.
  { files: ["src/contexts/**/domain/**"], rules: { "no-restricted-imports": imports(BASE_UI, UI_TIER, DOMAIN_PURE, DOMAIN_CHANCE) } },
  { files: ["src/contexts/**/domain/**"], ignores: TESTS, rules: { "no-restricted-imports": imports(BASE_UI, UI_TIER, DOMAIN_PURE, DOMAIN_CHANCE, DOMAIN_FILES), "no-restricted-syntax": syntax(...SERVER, ...CLOCK_AND_CHANCE), "no-restricted-globals": ["error", ...DOMAIN_GLOBALS] } },
  { files: ["src/contexts/**/application/**"], rules: { "no-restricted-imports": imports(BASE_UI, UI_TIER, APPLICATION_PORTS, APPLICATION_PLATFORM) } },
]);

export default eslintConfig;
