import { afterEach, describe, expect, it, vi } from "vitest";

describe("dsnPolicy loopback", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function policy(provider: string, options?: { allowLoopback?: boolean }) {
    vi.stubEnv("LINKEDIN_PROVIDER", provider);
    vi.stubEnv("DATABASE_URL", "postgres://x:x@localhost:1/x");
    vi.stubEnv("APP_URL", "http://localhost:3000");
    vi.stubEnv("BETTER_AUTH_SECRET", "x".repeat(40));
    vi.stubEnv("INTEGRATION_CREDENTIALS_KEY", "x".repeat(40));
    vi.stubEnv("UNSUBSCRIBE_SECRET", "x".repeat(40));
    vi.resetModules();
    const { dsnPolicy } = await import("../../../linkedin-composition");
    const { parseDsn } = await import("../unipile-dsn");
    const p = dsnPolicy(options);
    return { p, hostOf: (dsn: string, allowed: typeof p) => parseDsn(dsn, allowed)?.host ?? null };
  }

  it("NODE_ENV=test with the unipile provider still rejects localhost", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { p, hostOf } = await policy("unipile");
    expect(p.allowLoopback).toBe(false);
    expect(hostOf("localhost:4000", p)).toBeNull();
    expect(hostOf("127.0.0.1:4000", p)).toBeNull();
  });

  it("the fake provider accepts localhost", async () => {
    const { p, hostOf } = await policy("fake");
    expect(hostOf("localhost:4000", p)).toBe("localhost:4000");
  });

  it("an explicit option accepts localhost", async () => {
    const { p, hostOf } = await policy("unipile", { allowLoopback: true });
    expect(hostOf("127.0.0.1:4000", p)).toBe("127.0.0.1:4000");
  });
});
