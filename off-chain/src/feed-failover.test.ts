import { afterEach, expect, it, vi } from "vitest";
import { feedSources, liveSources, providerUnavailable, shareFeedRead } from "./feed-failover.js";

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

it("keeps the backup available after a temporary connection loss", async () => {
  const fromSource = feedSources("primary", "backup");
  const read = vi.fn().mockRejectedValueOnce({ status: 503 }).mockRejectedValueOnce({ code: "ECONNRESET" })
    .mockRejectedValueOnce({ status: 503 }).mockResolvedValueOnce("verified");
  await expect(fromSource(read)).rejects.toThrow("Both Preprod");
  await expect(fromSource(read)).resolves.toBe("verified");
});

it("recovers a shared live read after both providers drop out and reports only safe codes", async () => {
  vi.useFakeTimers();
  const report = vi.fn();
  const fromSource = liveSources(["demeter", "koios"], report);
  const read = vi.fn().mockRejectedValueOnce('{"code":"EAI_AGAIN","message":"secret"}')
    .mockRejectedValueOnce({ code: "EHOSTUNREACH" }).mockRejectedValueOnce({ status: 503 }).mockResolvedValueOnce("verified");
  const refresh = shareFeedRead(() => fromSource(read));
  const first = refresh();
  expect(refresh()).toBe(first);
  await vi.advanceTimersByTimeAsync(600);
  await expect(first).resolves.toBe("verified");
  expect(report.mock.calls).toEqual([["demeter", "EAI_AGAIN"], ["koios", "EHOSTUNREACH"], ["demeter", "HTTP 503"]]);
  expect(read.mock.calls.map(([provider]) => provider)).toEqual(["demeter", "koios", "demeter", "koios"]);
});

it("aborts a stuck attempt and stops an entire outage within the browser deadline", async () => {
  vi.useFakeTimers();
  const fromSource = liveSources(["demeter", "koios"]);
  const stuck = vi.fn((_name: string, _signal: AbortSignal) => new Promise<never>(() => {}));
  const result = expect(fromSource(stuck)).rejects.toMatchObject({ code: "ETIMEDOUT" });
  await vi.advanceTimersByTimeAsync(6_000);
  expect(stuck.mock.calls[0][1].aborted).toBe(true);
  expect(stuck.mock.calls[1][0]).toBe("koios");
  await vi.advanceTimersByTimeAsync(11_000);
  await result;
  expect(stuck.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
  await expect(fromSource(async () => "recovered")).resolves.toBe("recovered");
});

it("respects provider throttling across reads and restores primary priority when the limit clears", async () => {
  vi.useFakeTimers();
  const fromSource = liveSources(["demeter", "koios"]);
  const read = vi.fn(async (name: string) => name).mockRejectedValueOnce({ status: 429 });
  await expect(fromSource(read)).resolves.toBe("koios");
  await expect(fromSource(read)).resolves.toBe("koios");
  vi.advanceTimersByTime(60_000);
  await expect(fromSource(read)).resolves.toBe("demeter");
  expect(read.mock.calls.map(([name]) => name)).toEqual(["demeter", "koios", "koios", "demeter"]);
});

it("stops on invalid data and preserves stale or suspended results during recovery", async () => {
  for (const answer of ["stale", "suspended", "invalid"]) {
    const fromSource = liveSources(["demeter", "koios"]);
    const read = vi.fn().mockRejectedValueOnce({ status: 502 }).mockResolvedValue("live");
    if (answer === "invalid") {
      read.mockRejectedValueOnce(new Error("Feed identity mismatch"));
      await expect(fromSource(read)).rejects.toThrow("identity");
    } else {
      read.mockResolvedValueOnce(answer);
      await expect(fromSource(read)).resolves.toBe(answer);
    }
    expect(read).toHaveBeenCalledTimes(2);
  }
});
