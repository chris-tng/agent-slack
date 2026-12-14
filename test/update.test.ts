import { describe, expect, test } from "bun:test";
import { compareSemver, fetchLatestVersion, getUpdateCommand } from "../src/lib/update.ts";

test("a fork without releases never falls back to another distribution", async () => {
  const original = globalThis.fetch;
  const requests: string[] = [];
  try {
    globalThis.fetch = (async (url: string) => {
      requests.push(String(url));
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    expect(await fetchLatestVersion()).toBeNull();
    expect(requests).toEqual([
      "https://api.github.com/repos/chris-tng/agent-slack/releases/latest",
    ]);
    expect(getUpdateCommand("source")).toContain("https://github.com/chris-tng/agent-slack");
    expect(getUpdateCommand("binary")).toBe("agent-slack update");
  } finally {
    globalThis.fetch = original;
  }
});

describe("compareSemver", () => {
  test("equal versions return 0", () => {
    expect(compareSemver("1.2.3", "1.2.3")).toBe(0);
  });

  test("strips v prefix", () => {
    expect(compareSemver("v1.2.3", "1.2.3")).toBe(0);
  });

  test("newer major", () => {
    expect(compareSemver("2.0.0", "1.9.9")).toBeGreaterThan(0);
  });

  test("newer minor", () => {
    expect(compareSemver("1.3.0", "1.2.9")).toBeGreaterThan(0);
  });

  test("newer patch", () => {
    expect(compareSemver("1.2.4", "1.2.3")).toBeGreaterThan(0);
  });

  test("older version returns negative", () => {
    expect(compareSemver("0.1.0", "0.2.0")).toBeLessThan(0);
  });

  test("handles 0.x versions", () => {
    expect(compareSemver("0.2.10", "0.2.9")).toBeGreaterThan(0);
    expect(compareSemver("0.2.10", "0.2.10")).toBe(0);
    expect(compareSemver("0.2.10", "0.3.0")).toBeLessThan(0);
  });
});
