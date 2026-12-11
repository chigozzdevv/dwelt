import type { LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createVenueLookup, publisherExchangeFetch } from "./venue-fetch.js";

afterEach(() => vi.unstubAllEnvs());

function lookup(resolve: LookupFunction, all = true) {
  return new Promise<string | LookupAddress[]>((done, fail) => {
    resolve("api.kraken.com", { all }, (error, address) => error ? fail(error) : done(address));
  });
}

it("uses cached IPv4 answers only for the shortest TTL in the chain", async () => {
  let time = 0;
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
    Status: 0,
    Answer: [
      { type: 5, TTL: 2, data: "edge.example." },
      { type: 1, TTL: 80, data: "192.0.2.1" },
      { type: 1, TTL: 120, data: "192.0.2.2" },
      { type: 28, TTL: 1, data: "2001:db8::1" },
    ],
  }));
  const resolve = createVenueLookup(request, () => time);
  expect(await lookup(resolve)).toEqual([
    { address: "192.0.2.1", family: 4 }, { address: "192.0.2.2", family: 4 },
  ]);
  expect(String(request.mock.calls[0][0])).toBe("https://dns.google/resolve?name=api.kraken.com&type=A");
  expect(request.mock.calls[0][1]).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
  time = 1_999;
  expect(await lookup(resolve, false)).toBe("192.0.2.1");
  expect(request).toHaveBeenCalledTimes(1);
  time = 2_000;
  await lookup(resolve);
  expect(request).toHaveBeenCalledTimes(2);
});

it("fails closed on errors and refreshes after a zero-TTL answer", async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ Status: 0, Answer: [{ type: 1, TTL: 0, data: "192.0.2.1" }] }))
    .mockResolvedValueOnce(Response.json({ Status: 0, Answer: [{ type: 1, TTL: 100, data: "bad address" }] }));
  const resolve = createVenueLookup(request, () => 0);
  await expect(lookup(resolve)).rejects.toMatchObject({ code: "EAI_AGAIN" });
  expect(await lookup(resolve, false)).toBe("192.0.2.1");
  await expect(lookup(resolve)).rejects.toMatchObject({ code: "ENOTFOUND" });
  expect(request).toHaveBeenCalledTimes(3);
});

it("opts in per process and restricts requests to the configured exchange URLs", async () => {
  vi.stubEnv("DWELT_EXCHANGE_DOH", "");
  expect(publisherExchangeFetch()).toBeUndefined();
  vi.stubEnv("DWELT_EXCHANGE_DOH", "1");
  const request = publisherExchangeFetch()!;
  expect(publisherExchangeFetch()).toBe(request);
  await expect(request("https://example.com")).rejects.toThrow(/configured price venues/);
  await expect(request("https://api.kraken.com/")).rejects.toThrow(/configured price venues/);
});
