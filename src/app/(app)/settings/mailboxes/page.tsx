import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { getOrgTimeZone } from "@/components/shell/org-time-zone";
import { PageSkeleton } from "@/components/shell/page-skeleton";
import { requireOrgContext } from "@/contexts/identity/infrastructure/session";
import { getEmailRules } from "@/contexts/outreach/email/application/email-rules";
import { listMailboxes } from "@/contexts/outreach/email/application/mailbox-management";
import { mailboxDeps, emailRulesDeps, unsubscribeUnreachable } from "@/contexts/outreach/infrastructure/composition";
import { isOwnerOrAdmin } from "@/contexts/tenancy/domain/roles";
import { toActor } from "@/app/_lib/api";
import { timeZoneOptions } from "../time-zone-options";
import { MailboxList } from "./mailbox-list";
import { SenderDnsFallback, SenderDnsSection } from "./sender-dns-section";
import { SendingRulesForm } from "./sending-rules-form";
import { toJson } from "@/shared/json";

export const metadata: Metadata = { title: "Mailboxes" };

export default function MailboxesPage() {
  return (
    <div className="max-w-3xl">
      <Suspense fallback={<PageSkeleton shape="form" />}>
        <Mailboxes />
      </Suspense>
    </div>
  );
}

async function Mailboxes() {
  await connection();
  const ctx = await requireOrgContext();
  const actor = toActor(ctx);
  const { policy } = mailboxDeps();
  const [mailboxes, rules, orgTimeZone] = await Promise.all([listMailboxes(mailboxDeps(), actor), getEmailRules(emailRulesDeps(), actor), getOrgTimeZone()]);
  const saved = mailboxes.filter((m) => m.ownHours).map((m) => m.workingHours?.timeZone).filter((zone): zone is string => Boolean(zone));
  const zones = timeZoneOptions(Intl.supportedValuesOf("timeZone"), orgTimeZone);
  for (const zone of saved) if (!zones.includes(zone)) zones.push(zone);
  const canManage = isOwnerOrAdmin(ctx.role);
  return (
    <MailboxList
      mailboxes={toJson(mailboxes)}
      canManage={canManage}
      takeoverAfterHours={rules.takeoverAfterHours}
      allowedDomains={policy.allowedDomains}
      unsubscribeUnreachable={unsubscribeUnreachable()}
      zones={zones}
      defaultTimeZone={orgTimeZone}
      dns={
        mailboxes.length > 0 ? (
          <Suspense fallback={<SenderDnsFallback />}>
            <SenderDnsSection addresses={mailboxes.map((m) => m.emailAddress)} />
          </Suspense>
        ) : null
      }
      rules={<SendingRulesForm rules={{ sendGapMinutes: rules.sendGapMinutes, takeoverAfterHours: rules.takeoverAfterHours, senderPostalAddress: rules.senderPostalAddress }} canEdit={canManage} />}
    />
  );
}
