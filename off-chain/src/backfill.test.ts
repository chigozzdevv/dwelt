import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mConStr0, serializeData } from "@meshsdk/core";
import { expect, it, vi } from "vitest";
import { AdaArchive } from "./backfill.js";
import { fxReportData } from "./fx.js";

const feed = { address: "test-script", policyId: "a".repeat(56), tokenName: "4144", maxAgeMs: 120_000 };
const hex = (value: number) => value.toString(16).padStart(64, "0");
const tx = (height: number) => hex(height);
const unit = feed.policyId + feed.tokenName;
const fast = async () => undefined;

function ledger(reports: number[], height: number, indexer: "koios" | "blockfrost" = "koios") {
  let tip = height;
  const rewritten = new Set<number>();
  const provider = {
    get: vi.fn(async (path: string) => {
      if (path === "tip") return [{ block_height: tip, hash: hex(tip + 1000) }];
      if (path === "blocks/latest") return { height: tip, hash: hex(tip + 1000) };
      if (path.startsWith("blocks/")) {
        const block = Number(path.slice("blocks/".length));
        return { height: block, hash: hex(block + (rewritten.has(block) ? 2000 : 1000)) };
      }
      const query = new URL(path, "https://example.com").searchParams;
      if (path.startsWith("blocks?")) {
        const block = Number(query.get("block_height")!.slice(3));
        return [{ block_height: block, hash: hex(block + (rewritten.has(block) ? 2000 : 1000)) }];
      }
      const from = Number(indexer === "blockfrost" ? query.get("from") : query.get("_after_block_height"));
      const to = Number(indexer === "blockfrost" ? query.get("to") : query.get("block_height")!.slice(4));
      const count = Number(query.get(indexer === "blockfrost" ? "count" : "limit"));
      return reports.filter(block => block >= from && block <= to).slice(0, count)
        .map(block => ({ tx_hash: tx(block), block_height: block, block_time: block }));
    }),
    fetchUTxOs: vi.fn(async (hash: string) => {
      const block = Number(BigInt(`0x${hash}`));
      const observedAtMs = BigInt(block) * 1_000n - 1_000n;
      const report = { stableUsdMicros: 125_000n, observedAtMs, expiresAtMs: observedAtMs + 120_000n };
      const bytes = (text: string) => Buffer.from(text).toString("hex");
      const evidence = ["coinbase", "kraken"].map(venue =>
        mConStr0([bytes(venue), bytes("ADA/USD"), bytes("1"), observedAtMs, report.stableUsdMicros]));
      return [{
        input: { txHash: hash, outputIndex: 0 },
        output: {
          address: feed.address,
          amount: [{ unit: "lovelace", quantity: "4000000" }, { unit, quantity: "1" }],
          plutusData: serializeData(fxReportData(report, evidence), "Mesh"),
        },
      }];
    }),
  };
  return { provider, rewritten, setTip(value: number) { tip = value; } };
}

async function withArchive(task: (state: string, archive: AdaArchive) => Promise<void>) {
  const state = await mkdtemp(join(tmpdir(), "dwelt-archive-test-"));
  try {
    await task(state, new AdaArchive(state, feed, tx(100)));
  } finally {
    await rm(state, { force: true, recursive: true });
  }
}

it("waits 12 blocks and resumes only after the last saved block", async () => {
  await withArchive(async (state, archive) => {
    const chain = ledger([100, 101], 112);
    expect(await archive.sync(chain.provider, undefined, fast)).toEqual({ added: 1, more: false });
    expect((await archive.status()).latest?.transaction).toBe(tx(100));
    chain.setTip(113);
    const restarted = new AdaArchive(state, feed, tx(100));
    expect(await restarted.sync(chain.provider, undefined, fast)).toEqual({ added: 1, more: false });
    expect(await restarted.sync(chain.provider, undefined, fast)).toEqual({ added: 0, more: false });
    expect(chain.provider.fetchUTxOs.mock.calls.map(([hash]) => hash)).toEqual([tx(100), tx(101)]);
    const cursor = await restarted.status();
    expect(cursor).toMatchObject({ reportCount: 2, segmentCount: 2, checkpoint: { height: 101 }, latest: { transaction: tx(101) } });
    const reports = [];
    for await (const report of restarted.reports(cursor)) reports.push(report.transaction);
    expect(reports).toEqual([tx(100), tx(101)]);
  });
});

it("resumes a Koios archive through Demeter without changing its checkpoint rules", async () => {
  await withArchive(async (state, archive) => {
    const koios = ledger([100, 101, 102], 112);
    await archive.sync(koios.provider, undefined, fast);
    const demeter = ledger([100, 101, 102], 113, "blockfrost");
    const resumed = new AdaArchive(state, feed, tx(100), "blockfrost");
    expect(await resumed.sync(demeter.provider, undefined, fast)).toEqual({ added: 1, more: false });
    expect((await resumed.status()).checkpoint?.height).toBe(101);
    expect(demeter.provider.get).toHaveBeenCalledWith("blocks/100");
    expect(demeter.provider.get).toHaveBeenCalledWith(`assets/${unit}/transactions?from=101&to=101&order=asc&count=49&page=1`);
    expect(demeter.provider.fetchUTxOs).toHaveBeenCalledExactlyOnceWith(tx(101), undefined);
  });
});

it("adopts a durable segment after a crash before the cursor write", async () => {
  await withArchive(async (state, archive) => {
    const chain = ledger([100], 112);
    await archive.sync(chain.provider, undefined, fast);
    await unlink(join(state, "cursor.json"));
    const restarted = new AdaArchive(state, feed, tx(100));
    expect(await restarted.sync(chain.provider, undefined, fast)).toEqual({ added: 1, more: false });
    expect((await restarted.status()).reportCount).toBe(1);
    expect(chain.provider.fetchUTxOs).toHaveBeenCalledTimes(1);
  });
});

it("leaves archived data intact if a settled checkpoint changes", async () => {
  await withArchive(async (_state, archive) => {
    const chain = ledger([100, 101], 112);
    await archive.sync(chain.provider, undefined, fast);
    const checkpoint = await archive.status();
    chain.setTip(113);
    chain.rewritten.add(100);
    await expect(archive.sync(chain.provider, undefined, fast)).rejects.toThrow(/checkpoint changed/);
    expect(await archive.status()).toEqual(checkpoint);
    expect(chain.provider.fetchUTxOs).toHaveBeenCalledTimes(1);
  });
});

it("bounds catch-up batches and retries from the saved block", async () => {
  await withArchive(async (_state, archive) => {
    const chain = ledger(Array.from({ length: 51 }, (_, index) => 100 + index), 162);
    expect(await archive.sync(chain.provider, undefined, fast)).toEqual({ added: 48, more: true });
    expect(await archive.sync(chain.provider, undefined, fast)).toEqual({ added: 3, more: false });
    expect((await archive.status()).reportCount).toBe(51);
    expect(chain.provider.fetchUTxOs).toHaveBeenCalledTimes(51);
  });
});
