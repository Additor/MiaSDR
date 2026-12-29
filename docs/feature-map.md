# Feature map

Where each feature lives and which browser specs cover it. Use it to find the code behind a screen, and to pick the specs to run after a change. `src/architecture/feature-map.test.ts` fails when a page or a spec is missing here, or when a path below no longer exists.

Paths in the Use cases column start at `src/contexts`. Each use case takes its stores through ports; the context's `infrastructure/composition.ts`, or a file in `src/composition` when the wiring spans contexts, passes them in.

| Feature | Pages | Use cases | Specs |
|---|---|---|---|
| First account, sign-in, passwords | `(auth)/setup`, `(auth)/sign-in`, `(auth)/sign-up`, `(auth)/forgot-password`, `(auth)/reset-password`, `(app)/onboarding`, `(app)/settings/account` | `tenancy/application/setup-instance.ts`, `tenancy/application/onboarding.ts` | 01, 03, 24 |
| Members and invitations | `(app)/settings/members`, `(auth)/accept-invitation` | `tenancy/application/member-management.ts`, `tenancy/application/invitation-view.ts` | 02, 14 |
| Organization settings and audit log | `(app)/settings`, `(app)/settings/organization`, `(app)/settings/audit-log` | `tenancy/application/organization-settings.ts`, `tenancy/application/audit-log.ts` | 18, 47 |
| Leads: import, list, filters, lead page | `(app)/leads`, `(app)/leads/import`, `(app)/settings/columns` | `people/application/import-leads.ts`, `people/application/lead-management.ts`, `people/application/custom-columns.ts` | 17, 26, 31, 32, 33, 34, 55 |
| LinkedIn lead searches | `(app)/leads/searches`, `(app)/leads/searches/batches` | `outreach/linkedin/application/linkedin-search.ts`, `outreach/linkedin/application/run-linkedin-search.ts`, `outreach/linkedin/application/linkedin-search-batch.ts` | 22, 30 |
| Campaigns | `(app)/campaigns` | `outreach/application/campaign-management.ts`, `outreach/application/campaign-lifecycle.ts`, `outreach/application/enrollment-admin.ts` | 04, 15, 52 |
| Email sending, mailboxes, inbound sync | `(app)/settings/mailboxes`, `(app)/settings/inbound-events` | `outreach/email/application/send-next-email.ts`, `outreach/email/application/sync-inbox.ts`, `outreach/email/application/mailbox-management.ts` | 05, 14, 18 |
| Unsubscribe and suppression | `(auth)/unsubscribe`, `(app)/settings/suppression` | `outreach/email/application/unsubscribe.ts`, `outreach/application/suppression-list.ts` | 05, 90 |
| LinkedIn accounts and sending | `(app)/settings/linkedin`, `(app)/settings/jobs` | `outreach/linkedin/application/linkedin-connect.ts`, `outreach/linkedin/application/send-next-linkedin.ts`, `outreach/linkedin/application/linkedin-operations.ts` | 19, 20 |
| Inbox and replies | `(app)/inbox`, `(app)/inbox/unmatched` | `conversations/application/inbox.ts`, `conversations/application/reply-handling.ts`, `conversations/application/reply-management.ts`, `conversations/application/linkedin-reply.ts` | 06, 16, 19, 25, 44, 45 |
| Reply types and AI instructions | `(app)/settings/replies`, `(app)/settings/instructions` | `conversations/ai/application/ai-jobs.ts`, `conversations/application/reply-handling.ts` | 06, 46 |
| Follow-ups after a reply | `(app)/campaigns`, `(app)/inbox` | `conversations/after-reply/application/after-reply.ts`, `conversations/after-reply/application/follow-up-jobs.ts` | 07 |
| Actions queue, tasks, assignment | `(app)/actions` | `conversations/actions/application/work-queue.ts`, `conversations/actions/application/tasks.ts`, `conversations/actions/application/assignment.ts` | 21, 42, 43 |
| Deals and pipeline | `(app)/crm/deals`, `(app)/crm/pipeline`, `(app)/settings/pipeline` | `deals/application/deals.ts`, `deals/application/deal-stages.ts` | 35 |
| Contacts and companies | `(app)/crm/contacts`, `(app)/crm/companies` | `people/application/add-contact.ts`, `people/application/convert-to-contact.ts`, `people/application/contact-delete.ts`, `people/application/company-lifecycle.ts` | 36, 38, 39, 40, 41 |
| Tables | `(app)/tables` | `grid/application/row-management.ts`, `grid/application/column-management.ts`, `grid/application/paste-management.ts`, `grid/application/import-export.ts`, `grid/application/campaign-handoff.ts` | 08, 10, 12, 13, 27, 28, 29, 48 |
| Enrichment and AI columns | `(app)/tables`, `(app)/settings/integrations` | `grid/enrichment/application/enrichment-run.ts`, `grid/enrichment/application/enrichment-worker.ts`, `integrations/application/integration-management.ts` | 11, 29 |
| Brain | `(app)/brain` | `brain/application/brain-items.ts` | 54, 56 |
| Mia: fill Brain, check fit, chat | `(app)/mia`, `(app)/brain`, `(app)/leads` | `mia/application/mia-use-cases.ts`, `mia/application/mia-worker.ts`, `mia/application/chat-use-cases.ts` | 56, 57, 58 |
| MCP and agents | `(app)/settings/mcp`, `(auth)/oauth/consent` | `agent-access/application/mcp-tokens.ts`, `outreach/application/agent-campaigns.ts` | 49, 50, 51, 53 |
| Analytics | `(app)/analytics` | `analytics/application/analytics-queries.ts` | 90 |
| Every main page on a phone, in the dark theme | | | 90 |
| Test-only routes stay off in production | | | 09 |

## Running some of the specs

`pnpm e2e -- 35-deals 41-contact` runs the specs whose file name contains one of those words. Each run starts on an empty database, and a spec creates the owner account and seeds the rest itself, so it runs alone. Two do not:

| Spec | Needs |
|---|---|
| 01 | An empty install, so it runs first |
| 03 | 02, which creates the member whose password it resets |

A new spec seeds what it needs through `e2e/support` and puts a tag of its own (`unique()`) in every name, so it neither needs an earlier spec nor disturbs a later one.
