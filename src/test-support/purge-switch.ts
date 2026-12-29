import { sql } from "drizzle-orm";
import type { DbTx } from "@/platform/db/client";
import { rowsOf } from "@/platform/db/sql-values";

/** The purge switch as the transaction sees it, for a test that checks it is off. */
export async function purgeSwitchIsOn(tx: DbTx): Promise<boolean> {
  const [row] = rowsOf<{ on: boolean }>(await tx.execute(sql`select coalesce(current_setting('miasdr.allow_purge', true), '') = 'on' as on`));
  return row.on;
}
