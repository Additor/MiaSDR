import { sql } from "drizzle-orm";
import type { DbTx } from "./client";
import { advisoryLockTx, lockKeys } from "./advisory-locks";

/*
 * Lock primitives for the transactions that change one person across contexts: the conversion (deals) and the leads use
 * cases of "Contacts and Companies CRUD" in docs/decisions.md. The person advisory lock and the lock timeouts are generic
 * and live here; the conversation locks belong to conversations (`person-handling.ts`), which owns `conversations`.
 *
 * A person transaction meets reply ingest, suppression and the send engine on the same person. It runs with a 5 s lock
 * timeout and runs once more on a deadlock or a lock timeout through `retryOnce` in ./errors.
 */

/** The lock timeout of a conversion transaction while it holds nothing of the person. */
export const CONVERSION_LOCK_TIMEOUT = "5s";
/**
 * The lock timeout once the conversion holds the person's conversations or advisory lock. One writer steps outside the order
 * in docs/decisions.md ("Conversion and lock order"): ingest of a reply filed under one person from another person's address
 * holds the filed person's conversations before it learns the sender, so a cycle with it can form at a later wait. Postgres
 * resolves a cycle in the waiter whose `deadlock_timeout` (1 s by default) runs out first, and ingest does not retry in its
 * transaction. A wait shorter than that makes the conversion give way first: it rolls back, its caller runs it once more, and
 * ingest commits.
 */
export const HELD_LOCK_TIMEOUT = "300ms";

/** `value` as Postgres reads a duration (`300ms`, `5s`). It holds until the transaction ends. */
export const setLockTimeout = (tx: DbTx, value: string) => tx.execute(sql`select set_config('lock_timeout', ${value}, true)`);
/** The same for one statement's running time. */
export const setStatementTimeout = (tx: DbTx, value: string) => tx.execute(sql`select set_config('statement_timeout', ${value}, true)`);

/**
 * Serializes the writers that decide whether a person may receive outreach: every `stopContactTx` trigger, the restore of
 * a removed lead and the person deletes. They read facts about the person (a reply, another active enrollment, a send) and then
 * write enrollments, and without a shared lock each reads the world before the other commits. The lock is
 * transaction-scoped and keyed on the person; several people are taken in id order so two callers cannot wait on each other.
 */
export async function lockPersonOutreachTx(tx: DbTx, organizationId: string, personIds: string[]): Promise<void> {
  for (const id of lockOrder(personIds)) {
    await advisoryLockTx(tx, lockKeys.personOutreach(organizationId, id));
  }
}

/**
 * `lockPersonOutreachTx` for a batch, in one statement: the same keys in the same order (the JavaScript sort of the ids),
 * so it never waits in a cycle with the per-id version. Postgres takes the locks row by row as the function scan yields the
 * array, and `with ordinality` plus `order by` pin that order. One round trip for the batch instead of one per id.
 */
export async function lockPeopleOutreachTx(tx: DbTx, organizationId: string, personIds: readonly string[]): Promise<void> {
  const keys = lockOrder(personIds).map((id) => lockKeys.personOutreach(organizationId, id));
  if (keys.length === 0) return;
  await tx.execute(sql`
    select count(*) from (
      select pg_advisory_xact_lock(hashtextextended(k.key, 0))
      from jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) with ordinality as k(key, n)
      order by k.n
    ) locked`);
}

/**
 * The ids in lowercase, without repeats, sorted. Postgres prints a uuid in lowercase, and a request may send one in
 * uppercase (`z.uuid()` takes both), so the key must not depend on the case the caller had.
 */
const lockOrder = (personIds: readonly string[]) => [...new Set(personIds.map((id) => id.toLowerCase()))].sort();
