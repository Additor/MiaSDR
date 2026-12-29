import { isLocalOrigin } from "@/shared/local-origin";
import { readFileSync } from "node:fs";
import { env } from "@/shared/env";
import type { CampaignDeps } from "../application/campaign-management";
import type { EmailRulesDeps } from "../email/application/email-rules";
import type { SendPauseDeps } from "../application/send-pause";
import { db } from "@/platform/db/client";
import { auditSink, recordAudit } from "@/contexts/tenancy/infrastructure/audit";
import { mergeChannelSettings } from "@/contexts/tenancy/infrastructure/channel-settings";
import { parseAllowedDomains, type MailboxDeps, type MailboxDomainPolicy } from "../email/application/mailbox-management";
import type { MergeFieldSource } from "../application/merge-fields";
import { createEmailJobs } from "../email/application/email-jobs";
import type { ContactStop, InboxFiling, PersonTimeline } from "../application/inbound-ports";
import { createInboxJobs } from "../email/application/inbox-jobs";
import type { MailboxProvider } from "../email/application/ports";
import type { EngineDeps } from "../email/application/send-next-email";
import { reconcileTestSends, type TestSendDeps } from "../email/application/send-test-email";
import type { SuppressionStore } from "../email/application/unsubscribe";
import type { SuppressionListDeps } from "../application/suppression-list";
import { drizzleChannelSettingsStore, readSenderPostalAddress } from "./drizzle-channel-settings-store";
import { drizzleEnrollmentAdminStore } from "./drizzle-enrollment-admin";
import { createDrizzleInboundStore } from "../email/infrastructure/drizzle-inbound-store";
import { drizzleMergeFieldSource, drizzleRunningFieldUse } from "./drizzle-merge-fields";
import type { RunningFieldUse } from "@/contexts/people/application/custom-columns";
import { drizzleOutreachStore } from "../email/infrastructure/drizzle-outreach-store";
import { createSuppressionStore } from "./suppression-store";
import { drizzleSuppressionListStore } from "./drizzle-suppression-list-store";
import { drizzleTestSendStore } from "../email/infrastructure/drizzle-test-send-store";
import { drizzleCampaignStore, drizzleMailboxStore } from "./drizzle-management-stores";
import { FakeMailboxProvider } from "../email/infrastructure/fake-mailbox-provider";
import { GmailMailboxProvider, parseServiceAccountJson } from "../email/infrastructure/gmail-mailbox-provider";
import { notConfiguredProvider } from "../email/infrastructure/not-configured-provider";
import { processGlobal } from "@/shared/process-global";
import { errorText } from "@/shared/error-text";

/** Enrollment admin store. Pages read the available senders from it. */
export { drizzleEnrollmentAdminStore as enrollmentAdminStore } from "./drizzle-enrollment-admin";

/** Enrolls people in an email campaign inside the caller's transaction (grid's campaign handoff). */
export { enrollPickedTx, readEnrollBlocks } from "./enrollment-eligibility";

/** Cross-campaign notices reader. The notice use cases take it directly. */
export { drizzleCrossCampaignNotices as crossCampaignNotices } from "./drizzle-cross-campaign-notices";

const globalForFake = processGlobal<{ __miasdrFakeMailbox?: FakeMailboxProvider; __miasdrGmail?: GmailMailboxProvider }>();

/** One instance per process, so the per-mailbox token cache is shared. */
function gmailProvider(): GmailMailboxProvider {
  if (globalForFake.__miasdrGmail) return globalForFake.__miasdrGmail;
  const { GOOGLE_SERVICE_ACCOUNT_JSON: json, GOOGLE_SERVICE_ACCOUNT_FILE: file } = env();
  if (!json && !file) {
    throw new Error("MAILBOX_PROVIDER=gmail needs a service account key. Set GOOGLE_SERVICE_ACCOUNT_JSON or GOOGLE_SERVICE_ACCOUNT_FILE.");
  }
  let raw = json;
  if (!raw && file) {
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      throw new Error(`Could not read the Google service account key file at ${file}. Check the path and that the file is mounted into the container.`);
    }
  }
  globalForFake.__miasdrGmail = new GmailMailboxProvider({ credentials: parseServiceAccountJson(raw as string) });
  return globalForFake.__miasdrGmail;
}

/** The one place that decides which mail adapter is live. */
export function mailboxProvider(): MailboxProvider {
  if (env().MAILBOX_PROVIDER === "fake") {
    globalForFake.__miasdrFakeMailbox ??= new FakeMailboxProvider();
    return globalForFake.__miasdrFakeMailbox;
  }
  if (env().MAILBOX_PROVIDER === "gmail") return gmailProvider();
  return notConfiguredProvider;
}

/** The onboarding checklist's campaign counts, which tenancy reads through a port. */
export { onboardingCampaignFacts } from "./onboarding-campaign-facts";
export { resolveTxtRecords } from "../email/infrastructure/dns-txt-resolver";

/** The organization's email channel settings. */
export const emailRulesDeps = (): EmailRulesDeps => ({ settings: drizzleChannelSettingsStore });

/** The organization's sending pause, which writes an audit row on each change. */
export const sendPauseDeps = (): SendPauseDeps => ({
  settings: drizzleChannelSettingsStore,
  savePause: (organizationId, pause, userId, audit) =>
    db.transaction(async (tx) => {
      await mergeChannelSettings(tx, organizationId, "general", { sendingPaused: pause }, userId);
      await recordAudit(tx, audit);
    }),
});

/** Merge fields offered in the sequence editor. */
export const mergeFieldDeps = (): { source: MergeFieldSource } => ({ source: drizzleMergeFieldSource });

export const runningFieldUse = (): RunningFieldUse => drizzleRunningFieldUse;

/** Public unsubscribe link: the suppression store and the token secret. src/composition passes conversations' contact stop. */
export const unsubscribeDeps = (stop: ContactStop): { store: SuppressionStore; secret: string } => ({ store: createSuppressionStore(stop), secret: env().UNSUBSCRIBE_SECRET });

/** Settings, Suppression list: reads the list, and adds through the same stop that ends follow-ups. */
export const suppressionListDeps = (stop: ContactStop): SuppressionListDeps => ({ list: drizzleSuppressionListStore, suppress: createSuppressionStore(stop) });

/** Real mail is on and `APP_URL` is an address recipients cannot open. The demo `fake` provider sends nothing, so it passes. */
export const unsubscribeUnreachable = (): boolean => env().MAILBOX_PROVIDER === "gmail" && isLocalOrigin(env().APP_URL);

/** Only real mail needs the address: the fake provider keeps mail in memory, and no other provider connects a mailbox. */
export const postalAddressRequired = (): boolean => env().MAILBOX_PROVIDER === "gmail";

export const campaignDeps = (): CampaignDeps => ({
  campaigns: drizzleCampaignStore,
  mailboxes: drizzleMailboxStore,
  fields: drizzleMergeFieldSource,
  audit: auditSink,
  admin: drizzleEnrollmentAdminStore,
  unreachableUnsubscribe: unsubscribeUnreachable(),
  postalAddress: { required: postalAddressRequired(), read: readSenderPostalAddress },
});

function mailboxDomainPolicy(): MailboxDomainPolicy {
  return { allowedDomains: parseAllowedDomains(env().MAILBOX_ALLOWED_DOMAINS) };
}

export const mailboxDeps = (): MailboxDeps => ({ mailboxes: drizzleMailboxStore, provider: mailboxProvider(), now: () => new Date(), policy: mailboxDomainPolicy() });

export function testSendDeps(): TestSendDeps {
  return {
    store: drizzleTestSendStore,
    provider: mailboxProvider(),
    clock: { now: () => new Date() },
    appUrl: env().APP_URL,
    unsubscribeSecret: env().UNSUBSCRIBE_SECRET,
    domainPolicy: mailboxDomainPolicy(),
  };
}

function engineDeps(): EngineDeps {
  return {
    store: drizzleOutreachStore,
    provider: mailboxProvider(),
    clock: { now: () => new Date() },
    random: Math.random,
    appUrl: env().APP_URL,
    unsubscribeSecret: env().UNSUBSCRIBE_SECRET,
    domainPolicy: mailboxDomainPolicy(),
  };
}

/** Email jobs run only when an adapter is selected: Gmail, or the demo `fake` provider. */
export function emailJobs(inbox: InboxFiling, stop: ContactStop, timeline: PersonTimeline) {
  const provider = env().MAILBOX_PROVIDER;
  if (provider !== "fake" && provider !== "gmail") return [];
  try {
    // Inbox sync first, so a reply stops its sequence before the send job looks for due follow-ups.
    return [
      ...createInboxJobs({ store: createDrizzleInboundStore(inbox, stop, timeline), provider: mailboxProvider(), clock: { now: () => new Date() }, minIntervalSeconds: 60 }),
      ...createEmailJobs(engineDeps()),
      {
        name: "email.reconcile-test",
        failureKeys: [],
        async run() {
          const report = await reconcileTestSends(testSendDeps());
          return { processed: report.foundSent + report.notSent, more: report.checked >= 25, detail: { checked: report.checked, found_sent: report.foundSent, not_sent: report.notSent, waiting: report.waiting } };
        },
      },
    ];
  } catch (error) {
    // A missing or malformed key must not stop the app from booting; the mailbox page reports the same error.
    console.error(`Email jobs disabled: ${errorText(error)}`);
    return [];
  }
}
