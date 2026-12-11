import { expect, it } from "vitest";

import { newSoak, recordSample } from "./monitor-ada.mjs";

it("accounts for the known expiry and counts a publication delay once", () => {
  const soak = newSoak(1_000);
  const report = { output: "a#0", expiresAtMs: 21_000, confirmationDelayMs: 12_000 };
  recordSample(soak, { atMs: 1_000, provider: "koios", status: "live", report }, false, 35_000);
  recordSample(soak, { atMs: 16_000, provider: "koios", status: "live", report }, true, 35_000);
  recordSample(soak, { atMs: 31_000, provider: "koios", status: "expired", report }, true, 35_000);
  expect(soak.elapsedMs).toEqual({ live: 20_000, unfresh: 10_000, providerUnavailable: 0, unobserved: 0 });
  expect(soak.confirmation).toEqual({ count: 1, totalMs: 12_000, minMs: 12_000, maxMs: 12_000 });
});

it("keeps time spent offline or without provider measurements separate from stale feed time", () => {
  const soak = newSoak(1_000);
  const report = { output: "a#0", expiresAtMs: 100_000 };
  recordSample(soak, { atMs: 1_000, provider: "koios", status: "live", report }, false, 35_000);
  recordSample(soak, { atMs: 61_000, provider: "koios", status: "live", report }, false, 35_000);
  recordSample(soak, { atMs: 76_000, provider: "koios", status: "provider-unavailable" }, true, 35_000);
  recordSample(soak, { atMs: 91_000, provider: "koios", status: "provider-unavailable" }, true, 35_000);
  expect(soak.elapsedMs).toEqual({ live: 0, unfresh: 0, providerUnavailable: 15_000, unobserved: 75_000 });
  expect(soak.samples["provider-unavailable"]).toBe(2);
});
