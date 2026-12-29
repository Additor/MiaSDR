import { sql } from "drizzle-orm";
import { db } from "./client";

/** Whether the database answers a query. The liveness route asks this. */
export async function databaseAnswers(): Promise<boolean> {
  try {
    await db.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}
