import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A migration that reached `main` ran on somebody's database and never runs there again, so an edit to it reaches new installs
 * only. Each one stands here with the SHA-256 of its file. The one a branch adds joins the list when it is final.
 */
const RELEASED: Record<string, string> = {
  "0000_baseline.sql": "8ebede3bd20ee00b250d4a19337b2f3ff303493ec1942ec0a760d79ca033afa3",
  "0001_linkedin_account_provider.sql": "c64d574f3b51f596f51c8ee1f70b8679c600190e8312160c7ca51726c87ee76c",
  "0002_linkedin_inbound_lease.sql": "d708fd7f82bffb7c00254d2b85436618eded1b7be60e112b907cc72c6c0f5d4c",
  "0003_linkedin_former_account_ids.sql": "b47545992b2525ab0512b1c2c6893d492cc9397cc55c0ef76f77382983aa11f8",
  "0004_linkedin_gtm_api.sql": "aff6687282543156375533309e3832a465cdf8464d666b3786313c852cff2251",
  "0005_knowledge_structured_items.sql": "d77c751870a5987eb3e1048327cc044de4854744d0a76a8363953d28360cccd2",
  "0006_linkedin_open_operations.sql": "0586a77048c73a8b45c5f7d6b38ecbd6d1c520ea0c64b4872623878a583b0b28",
  "0007_mia_runs_and_suggestions.sql": "299ecfd2793fe48e8c9f4d4d7c5bbae11fdfb0d0eaffd3746befa3898b6b55fc",
  "0008_lead_fit.sql": "9b3cf924160747d5055bf8f70816ba1ea5a84ce146e685a45d42313e15f52d30",
  "0009_mia_chat.sql": "862ca6ee6863932fda6567937f1b888a043ad1e437ff50e500c2b22168c47d4e",
  "0010_mia_person_indexes.sql": "cfd348328744529015b8f3a15c5d42910aebc9ba77ca7b8c34d03a5af4e38ca5",
};

const DIR = path.resolve(__dirname, "../../drizzle");
const hashOf = (name: string) => createHash("sha256").update(readFileSync(path.join(DIR, name))).digest("hex");

describe("released migrations", () => {
  const files = readdirSync(DIR).filter((name) => name.endsWith(".sql")).sort();

  it("stay as they were released", () => {
    const changed = Object.keys(RELEASED).filter((name) => !files.includes(name) || hashOf(name) !== RELEASED[name]);
    expect(changed, "Restore the file and put the change in a new migration: `pnpm db:generate`.").toEqual([]);
  });

  it("are all listed but the newest", () => {
    const unlisted = files.slice(0, -1).filter((name) => !(name in RELEASED));
    expect(unlisted, "Add the file to RELEASED with its hash: `shasum -a 256 drizzle/<file>`.").toEqual([]);
  });
});
