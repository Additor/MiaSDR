import { sql } from "drizzle-orm";
import type { DbTx } from "./client";

declare const LOCK: unique symbol;
/** A key from `lockKeys`. Two writers that spell one key in two ways do not wait for each other, so no caller writes a key by hand. */
export type LockKey = string & { readonly [LOCK]: true };

const key = (...parts: string[]) => parts.join(":") as LockKey;

/** Every advisory lock of the app. "Lock modes" in docs/database.md says who takes the agent-send lock, and how. */
export const lockKeys = {
  /** Agent actions against a policy save, a token revoke and a member change. */
  agentSend: (organizationId: string) => key("agent-send", organizationId),
  /** Agent enrollments of one organization, which count against one cap. */
  agentEnroll: (organizationId: string) => key("agent-enroll", organizationId),
  /** The writers of one company domain or alias. */
  companyDomain: (organizationId: string, domain: string) => key("leads-company-domain", organizationId, domain),
  /** The writers of the custom field registry of people or companies. */
  fields: (organizationId: string, entity: "people" | "companies") => key("leads-columns", organizationId, entity),
  /** Imports, found people, and the merge and delete of a company. */
  leadsImport: (organizationId: string) => key("leads-import", organizationId),
  /** The stage list of the organization's pipeline. */
  dealStages: (organizationId: string) => key("deal-stages", organizationId),
  /** Open LinkedIn connect links, which a vendor may only tell apart one at a time. */
  linkedinConnectLink: (organizationId: string) => key("linkedin-connect-link", organizationId),
  /** Setting and clearing one person's do not contact flag. */
  doNotContact: (personId: string) => key("dnc", personId),
  /** Whether one person may receive outreach (`person-locks.ts`). */
  personOutreach: (organizationId: string, personId: string) => key("person-outreach", organizationId, personId),
  /** The first setup of the install. */
  setup: () => key("instance-setup"),
};

/**
 * Takes an advisory lock and holds it until the transaction ends. It takes a `DbTx`, because on the pool Postgres would
 * release the lock as soon as the statement ends, and the caller would run unprotected.
 */
export async function advisoryLockTx(tx: DbTx, lock: LockKey, mode: "exclusive" | "shared" = "exclusive"): Promise<void> {
  await tx.execute(mode === "shared" ? sql`select pg_advisory_xact_lock_shared(hashtextextended(${lock}, 0))` : sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
}
