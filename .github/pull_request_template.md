## What this changes

<!-- What the code does now that it did not before, and why. Link the issue if there is one. -->

## How you checked it

- [ ] `pnpm verify` passes (types, lint, schema drift and every test, the integration tests included)
- [ ] The browser specs of the features it touches pass (`docs/feature-map.md` lists them), or it changes no screen
- [ ] No new `eslint-disable`, cast through `unknown` or allow-list entry, or its reason is written next to it
- [ ] A bug fix comes with a test that fails without the fix
- [ ] A schema change has a new migration, and a test over existing data when it changes rows
- [ ] `docs/decisions.md` and the user docs describe the new behavior
- [ ] Screens follow DESIGN.md (attach a screenshot for UI changes)
