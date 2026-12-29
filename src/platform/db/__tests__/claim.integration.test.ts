import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { describeDb, useTestEnv } from "@/test-support/db";
import { heldBy, heldSince } from "../claim";

/** Both halves of each fence, on one made-up queue row: the token, and the counter or time that covers a worker without tokens. */
describeDb("claim fences", () => {
  useTestEnv();
  const TOKEN = "11111111-1111-4111-8111-111111111111";
  const LATER = "22222222-2222-4222-8222-222222222222";
  const AT = new Date("2026-11-03T10:00:00.123Z");

  const matches = async (fence: ReturnType<typeof heldBy>, token: string | null = TOKEN) => {
    const { db } = await import("../client");
    const rows = await db.execute(sql`
      select 1 from (select ${token}::uuid as claim_token, 2 as attempts, ${AT.toISOString()}::timestamptz as claimed_at) q where ${fence}`);
    return [...rows].length === 1;
  };

  it("heldBy wants the same token and the same counter", async () => {
    expect(await matches(heldBy("q", { claimToken: TOKEN, attempts: 2 }))).toBe(true);
    expect(await matches(heldBy("q", { claimToken: LATER, attempts: 2 }))).toBe(false);
    expect(await matches(heldBy("q", { claimToken: TOKEN, attempts: 1 }))).toBe(false);
  });

  it("heldSince wants the same token and the same time", async () => {
    expect(await matches(heldSince("q", { claimToken: TOKEN }, "claimed_at", AT))).toBe(true);
    expect(await matches(heldSince("q", { claimToken: LATER }, "claimed_at", AT))).toBe(false);
    expect(await matches(heldSince("q", { claimToken: TOKEN }, "claimed_at", new Date(AT.getTime() + 1)))).toBe(false);
  });

  it("heldSince takes no token for a claim of a worker without tokens, and only for that", async () => {
    expect(await matches(heldSince("q", { claimToken: null }, "claimed_at", AT), null)).toBe(true);
    expect(await matches(heldSince("q", { claimToken: null }, "claimed_at", AT))).toBe(false);
  });
});
