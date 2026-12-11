import { afterEach, expect, it, vi } from "vitest";
import { feedSources, providerUnavailable, shareFeedRead } from "./feed-failover.js";

afterEach(() => { vi.useRealTimers(); });

it("accepts an authenticated stale reading without shopping for a fresher answer", async () => {
  const read = vi.fn(async (source: string) => source === "primary" ? "stale" : "live");
  await expect(feedSources("primary", "backup")(read)).resolves.toBe("stale");
  expect(read).toHaveBeenCalledTimes(1);
});

it("uses the backup after a failed read and probes the primary after its cooldown", async () => {
  vi.useFakeTimers();
  const fromSource = feedSources("primary", "backup");
  const read = vi.fn(async (source: string) => source).mockRejectedValueOnce(new Error("offline"));
  await expect(fromSource(read)).resolves.toBe("backup");
  await expect(fromSource(read)).resolves.toBe("backup");
  vi.advanceTimersByTime(30_000);
  await expect(fromSource(read)).resolves.toBe("primary");
  expect(read.mock.calls.flat()).toEqual(["primary", "backup", "backup", "primary"]);
});

it("does not retry archive integrity failures on another indexer", async () => {
  const fromSource = feedSources("primary", "backup", providerUnavailable);
  const read = vi.fn().mockRejectedValue(new Error("Native archive checkpoint changed"));
  await expect(fromSource(read)).rejects.toThrow("checkpoint changed");
  expect(read).toHaveBeenCalledOnce();
  expect(providerUnavailable('{"status":429}')).toBe(true);
  expect(providerUnavailable({ code: "ETIMEDOUT" })).toBe(true);
});

it("shares concurrent reads and retries from scratch after both sources fail", async () => {
  const fromSource = feedSources("primary", "backup");
  const read = vi.fn().mockRejectedValue(new Error("offline"));
  const snapshot = shareFeedRead(() => fromSource(read));
  const first = snapshot();
  expect(snapshot()).toBe(first);
  await expect(first).rejects.toThrow("offline");
  expect(read).toHaveBeenCalledTimes(2);
  read.mockResolvedValue("current");
  await expect(snapshot()).resolves.toBe("current");
});
