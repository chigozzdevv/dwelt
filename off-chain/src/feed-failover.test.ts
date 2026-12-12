import { afterEach, expect, it, vi } from "vitest";
import { feedSources, providerUnavailable, shareFeedRead } from "./feed-failover.js";

afterEach(() => { vi.useRealTimers(); });

it("accepts an authenticated stale reading without shopping for a fresher answer", async () => {
  const read = vi.fn(async (source: string) => source === "primary" ? "stale" : "live");
  await expect(feedSources("primary", "backup")(read)).resolves.toBe("stale");
  expect(read).toHaveBeenCalledTimes(1);
});

it("uses Koios for the failed request and starts the next read on Demeter", async () => {
  const fromSource = feedSources("demeter", "koios");
  const read = vi.fn(async (source: string) => source).mockRejectedValueOnce({ status: 503 });
  await expect(fromSource(read)).resolves.toBe("koios");
  await expect(fromSource(read)).resolves.toBe("demeter");
  expect(read.mock.calls.flat()).toEqual(["demeter", "koios", "demeter"]);
});

it("backs off a rate-limited Koios without delaying Demeter", async () => {
  vi.useFakeTimers();
  const fromSource = feedSources("demeter", "koios");
  const read = vi.fn(async (source: string) => { throw { status: source === "demeter" ? 503 : 429 }; });
  await expect(fromSource(read)).rejects.toThrow(/Both Preprod/);
  await expect(fromSource(read)).rejects.toMatchObject({ status: 503 });
  await expect(fromSource(async source => source)).resolves.toBe("demeter");
  vi.advanceTimersByTime(60_000);
  await expect(fromSource(read)).rejects.toThrow(/Both Preprod/);
  expect(read.mock.calls.flat()).toEqual(["demeter", "koios", "demeter", "demeter", "koios"]);
});

it("does not retry archive integrity failures on another indexer", async () => {
  const fromSource = feedSources("primary", "backup");
  const read = vi.fn().mockRejectedValue(new Error("Native archive checkpoint changed"));
  await expect(fromSource(read)).rejects.toThrow("checkpoint changed");
  expect(read).toHaveBeenCalledOnce();
  expect(providerUnavailable('{"status":429}')).toBe(true);
  expect(providerUnavailable({ code: "ETIMEDOUT" })).toBe(true);
});

it("shares concurrent reads and retries from scratch after both sources fail", async () => {
  const fromSource = feedSources("primary", "backup");
  const read = vi.fn().mockRejectedValue({ status: 503 });
  const snapshot = shareFeedRead(() => fromSource(read));
  const first = snapshot();
  expect(snapshot()).toBe(first);
  await expect(first).rejects.toThrow(/Both Preprod/);
  expect(read).toHaveBeenCalledTimes(2);
  read.mockResolvedValue("current");
  await expect(snapshot()).resolves.toBe("current");
});
