import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { preprodAdaFeed as feed } from "./preprod-feed.mjs";

const unit = feed.policyId + feed.tokenName;
const identity = { network: "preprod", pair: "ADA/USD", unit };
const statuses = ["live", "expired", "stale", "missing", "future", "invalid-report", "invalid-evidence", "provider-unavailable"];

export function newSoak(now) {
  return {
    version: 1, unit, startedAtMs: now, last: null,
    samples: Object.fromEntries(statuses.map(status => [status, 0])),
    elapsedMs: { live: 0, unfresh: 0, providerUnavailable: 0, unobserved: 0 },
    confirmation: { count: 0, totalMs: 0, minMs: null, maxMs: null },
    recentConfirmed: [],
  };
}

export function recordSample(state, sample, continuous, maxGapMs) {
  const previous = state.last;
  if (previous) {
    const elapsed = Math.max(0, sample.atMs - previous.atMs);
    if (!continuous || elapsed > maxGapMs || previous.provider !== sample.provider) {
      state.elapsedMs.unobserved += elapsed;
    } else if (previous.status === "provider-unavailable" && sample.status === "provider-unavailable") {
      state.elapsedMs.providerUnavailable += elapsed;
    } else if (previous.status === "live" && previous.report.expiresAtMs >= sample.atMs && sample.status === "live") {
      state.elapsedMs.live += elapsed;
    } else if (previous.report?.output === sample.report?.output &&
      previous.status === "live" && (sample.status === "expired" || sample.status === "stale")) {
      const live = Math.max(0, Math.min(elapsed, previous.report.expiresAtMs - previous.atMs));
      state.elapsedMs.live += live;
      state.elapsedMs.unfresh += elapsed - live;
    } else if (previous.status === sample.status && sample.status !== "live" && previous.report?.output === sample.report?.output) {
      state.elapsedMs.unfresh += elapsed;
    } else {
      state.elapsedMs.unobserved += elapsed;
    }
  }

  const report = sample.report;
  if (report?.confirmationDelayMs != null && !state.recentConfirmed.includes(report.output)) {
    const delay = report.confirmationDelayMs;
    const stats = state.confirmation;
    stats.count++;
    stats.totalMs += delay;
    stats.minMs = Math.min(stats.minMs ?? delay, delay);
    stats.maxMs = Math.max(stats.maxMs ?? delay, delay);
    state.recentConfirmed = [...state.recentConfirmed.slice(-127), report.output];
  }
  state.samples[sample.status]++;
  state.last = sample;
}

function summary(state) {
  const { count, totalMs, minMs, maxMs } = state.confirmation;
  const attempts = Object.values(state.samples).reduce((sum, samples) => sum + samples, 0);
  const checked = attempts - state.samples["provider-unavailable"];
  const measured = state.elapsedMs.live + state.elapsedMs.unfresh;
  const elapsed = measured + state.elapsedMs.providerUnavailable + state.elapsedMs.unobserved;
  return {
    startedAtMs: state.startedAtMs, throughMs: state.last?.atMs ?? null,
    samples: state.samples, elapsedMs: state.elapsedMs,
    healthyPollPercent: attempts ? 100 * state.samples.live / attempts : null,
    freshReadPercent: checked ? 100 * state.samples.live / checked : null,
    freshMeasuredTimePercent: measured ? 100 * state.elapsedMs.live / measured : null,
    measuredTimePercent: elapsed ? 100 * measured / elapsed : null,
    confirmationDelayMs: { count, min: minMs, mean: count ? Math.round(totalMs / count) : null, max: maxMs },
  };
}

async function loadSoak(path, required) {
  if (!path) return newSoak(Date.now());
  try {
    const state = JSON.parse(await readFile(path, "utf8"));
    if (state.version !== 1 || state.unit !== unit || !state.samples || !state.elapsedMs || !state.confirmation ||
        !Array.isArray(state.recentConfirmed)) throw new Error("The monitor state belongs to a different feed or version.");
    state.samples = { ...newSoak(Date.now()).samples, ...state.samples };
    return state;
  } catch (error) {
    if (!required && error.code === "ENOENT") return newSoak(Date.now());
    throw error;
  }
}

async function saveSoak(path, state) {
  if (!path) return;
  const candidate = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(candidate, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: "wx" });
    await rename(candidate, path);
  } finally {
    await unlink(candidate).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

function emit(event) {
  console.log(JSON.stringify({ ...identity, ...event }));
}

async function observe(provider, name, previous) {
  const [{ chainTime, findFxOracle, fxReportStatus, outRef }, { readAdaPublisherEvidence }] = await Promise.all([
    import("../dist/index.js"), import("../dist/usd-publisher.js"),
  ]);
  let outputs;
  let tipAtMs;
  try {
    [outputs, tipAtMs] = await Promise.all([provider.fetchAddressUTxOs(feed.address, unit), chainTime(provider)]);
  } catch {
    return { atMs: Date.now(), provider: name, status: "provider-unavailable" };
  }

  const atMs = Date.now();
  const result = { atMs, provider: name, tipAtMs, tipLagMs: Math.max(0, atMs - tipAtMs) };
  let current;
  try {
    current = await findFxOracle({ fetchAddressUTxOs: async () => outputs }, feed);
  } catch {
    return { ...result, status: "invalid-report" };
  }
  if (!current) return { ...result, status: "missing" };

  const { report, utxo } = current;
  const output = outRef(utxo);
  const observedAtMs = Number(report.observedAtMs);
  const expiresAtMs = Number(report.expiresAtMs);
  let confirmedAtMs = previous?.output === output ? previous.confirmedAtMs : null;
  if (confirmedAtMs == null) {
    const rows = await provider.get(`assets/${unit}/transactions?order=desc&count=8&page=1`).catch(() => []);
    const row = Array.isArray(rows) && rows.find(row => row?.tx_hash === utxo.input.txHash);
    const time = row ? Number(row.block_time) * 1000 : NaN;
    if (Number.isSafeInteger(time) && time >= observedAtMs && time <= atMs) confirmedAtMs = time;
  }

  let status = fxReportStatus(report, feed.maxAgeMs, BigInt(Math.max(tipAtMs, atMs)));
  try {
    readAdaPublisherEvidence(current);
  } catch {
    status = "invalid-evidence";
  }
  return { ...result, status, report: {
    output, usdMicros: report.stableUsdMicros.toString(), observedAtMs,
    expiresAtMs: Math.min(expiresAtMs, observedAtMs + feed.maxAgeMs),
    ageMs: atMs - observedAtMs, confirmedAtMs,
    confirmationDelayMs: confirmedAtMs == null ? null : confirmedAtMs - observedAtMs,
  } };
}

async function notify(webhook, event) {
  if (!webhook) return;
  try {
    const response = await fetch(webhook, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...identity, ...event }), signal: AbortSignal.timeout(5_000), redirect: "error",
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch {
    emit({ event: "ada-oracle-webhook-failed", atMs: Date.now() });
  }
}

async function monitoringProvider(name) {
  if (name === "koios") {
    const { KoiosPreprodProvider } = await import("../dist/koios-provider.js");
    return new KoiosPreprodProvider(process.env.KOIOS_API_TOKEN?.trim());
  }
  if (name === "demeter") {
    const { createProvider, publicProvider } = await import("../dist/node.js");
    const config = publicProvider("preprod", { DEMETER_API_KEY: process.env.DEMETER_API_KEY });
    if (!config) throw new Error("Demeter monitoring requires DEMETER_API_KEY.");
    const provider = createProvider(config);
    const http = Object.getOwnPropertyDescriptor(provider, "_axiosInstance")?.value;
    if (!http?.defaults || !http.interceptors?.request) throw new Error("This Mesh version cannot configure Demeter request deadlines.");
    http.defaults.timeout = 8_000;
    http.interceptors.request.use(request => {
      request.signal ??= AbortSignal.timeout(8_000);
      return request;
    });
    return provider;
  }
  throw new Error("Use --provider koios or --provider demeter.");
}

async function main() {
  const { values } = parseArgs({ options: {
    once: { type: "boolean" }, summary: { type: "boolean" }, state: { type: "string" },
    provider: { type: "string", default: "koios" }, "interval-seconds": { type: "string", default: "15" },
  } });
  if (values.summary) {
    if (!values.state) throw new Error("--summary requires --state.");
    emit({ event: "ada-oracle-soak", ...summary(await loadSoak(values.state, true)) });
    return;
  }
  const state = await loadSoak(values.state, false);

  const interval = Number(values["interval-seconds"]) * 1000;
  if (!Number.isInteger(interval) || interval < 5_000 || interval > 600_000) {
    throw new Error("Poll interval must be between 5 and 600 seconds.");
  }
  const name = values.provider;
  const provider = await monitoringProvider(name);
  const rawWebhook = process.env.DWELT_MONITOR_WEBHOOK_URL?.trim();
  const webhook = rawWebhook ? URL.parse(rawWebhook) : undefined;
  if (rawWebhook && (webhook?.protocol !== "https:" || webhook.username || webhook.password)) {
    throw new Error("The monitor webhook must be an HTTPS URL without user credentials.");
  }

  let continuous = false;
  do {
    const previous = state.last;
    const sample = await observe(provider, name, previous?.report);
    recordSample(state, sample, continuous, interval + 20_000);
    await saveSoak(values.state, state);
    emit({ event: "ada-oracle-health", ...sample, soak: summary(state) });
    if (sample.status !== (previous?.status ?? "live")) {
      const event = { event: "ada-oracle-status-change", previousStatus: previous?.status ?? null, ...sample };
      emit(event);
      await notify(webhook, event);
    }
    if (values.once) {
      process.exitCode = sample.status === "live" ? 0 : 1;
      return;
    }
    continuous = true;
    await sleep(Math.max(1000, interval - (Date.now() - sample.atMs)));
  } while (true);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    emit({ event: "ada-oracle-monitor-error", message: error instanceof Error ? error.message : "Monitor failed.", atMs: Date.now() });
    process.exitCode = 1;
  });
}
