import { isIPv4, type LookupFunction } from "node:net";
import type { LookupAddress } from "node:dns";
import { Agent } from "undici";
import { isTradeSourceUrl } from "./usd-source.js";

const RESOLVER = "https://dns.google/resolve";
const RESOLVER_ADDRESSES = ["8.8.8.8", "8.8.4.4"].map(address => ({ address, family: 4 }));
const RESOLVER_TIMEOUT_MS = 2_500;
const MAX_TTL_SECONDS = 300;

function fetchWithAgent(input: Parameters<typeof fetch>[0], init: RequestInit | undefined, dispatcher: Agent) {
  return fetch(input, { ...init, dispatcher } as unknown as RequestInit);
}

function addressLookup(resolve: (hostname: string) => Promise<LookupAddress[]>): LookupFunction {
  return (hostname, options, callback) => {
    void resolve(hostname).then(addresses => {
      if (options.family === 6 || addresses.length === 0) {
        callback(Object.assign(new Error(`No IPv4 address for ${hostname}.`), { code: "ENOTFOUND" }), "");
      } else if (options.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, 4);
      }
    }, cause => {
      callback(Object.assign(new Error(`DNS over HTTPS lookup failed for ${hostname}.`, { cause }), {
        code: "EAI_AGAIN",
      }), "");
    });
  };
}

export function createVenueLookup(request: typeof fetch, now = Date.now): LookupFunction {
  const cache = new Map<string, { addresses: LookupAddress[]; expiresAt: number }>();
  return addressLookup(async hostname => {
    const cached = cache.get(hostname);
    if (cached && cached.expiresAt > now()) return cached.addresses;

    const url = new URL(RESOLVER);
    url.searchParams.set("name", hostname);
    url.searchParams.set("type", "A");
    const response = await request(url, {
      redirect: "error",
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(RESOLVER_TIMEOUT_MS),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`DNS resolver returned HTTP ${response.status}.`);
    }
    const result = await response.json() as {
      Status?: unknown; Answer?: { type?: unknown; data?: unknown; TTL?: unknown }[];
    } | null;
    if (result?.Status !== 0 || !Array.isArray(result.Answer)) return [];
    const addresses: LookupAddress[] = [];
    let ttl = MAX_TTL_SECONDS;
    for (const record of result.Answer) {
      if (record?.type !== 1 && record?.type !== 5) continue;
      const seconds = record.TTL;
      ttl = typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 0 ? Math.min(ttl, seconds) : 0;
      if (record.type === 1 && typeof record.data === "string" && isIPv4(record.data)) {
        addresses.push({ address: record.data, family: 4 });
      }
    }
    if (addresses.length && ttl > 0) cache.set(hostname, { addresses, expiresAt: now() + ttl * 1_000 });
    return addresses;
  });
}

let dnsLookup: LookupFunction | undefined;

export function publisherDnsLookup(): LookupFunction {
  if (dnsLookup) return dnsLookup;

  const resolver = new Agent({ connect: {
    rejectUnauthorized: true,
    lookup: addressLookup(async hostname => hostname === "dns.google" ? RESOLVER_ADDRESSES : []),
  }, autoSelectFamily: true });
  dnsLookup = createVenueLookup((input, init) => fetchWithAgent(input, init, resolver));
  return dnsLookup;
}

let exchangeTransport: typeof fetch | undefined;

export function publisherExchangeFetch(): typeof fetch | undefined {
  if (process.env.DWELT_EXCHANGE_DOH !== "1") return undefined;
  if (exchangeTransport) return exchangeTransport;

  const exchange = new Agent({
    connect: {
      rejectUnauthorized: true,
      lookup: publisherDnsLookup(),
    },
    autoSelectFamily: true,
    keepAliveTimeout: 5_000,
    keepAliveMaxTimeout: 5_000,
  });
  exchangeTransport = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!isTradeSourceUrl(url)) throw new TypeError("DNS over HTTPS is only available for configured price venues.");
    return fetchWithAgent(input, { ...init, redirect: "error" }, exchange);
  };
  return exchangeTransport;
}
