import { Agent } from "node:https";
import { core, KoiosProvider, type PlutusScript, type UTxO } from "@meshsdk/core";
import { publisherDnsLookup } from "./venue-fetch.js";

const REQUEST_TIMEOUT_MS = 8_000;
const KOIOS_HOST = "preprod.koios.rest";
let retrySystemDnsAt = 0;
let koiosAgent: Agent | undefined;

type AddressOutput = {
  tx_hash: string;
  tx_index: number;
  value: string;
  asset_list: { policy_id: string; asset_name: string; quantity: string }[];
  datum_hash?: string;
  inline_datum?: { bytes: string };
  reference_script?: { hash: string; type: string; bytes: string };
};

type RequestFailure = { code?: string; message?: string; response?: { status: number; data: unknown } };

function addressOutput(address: string, entry: AddressOutput): UTxO {
  const ref = entry.reference_script;
  const refScript = ref?.bytes && (ref.type.startsWith("plutus") ? {
    code: core.normalizePlutusScript(ref.bytes, "DoubleCBOR"),
    version: ref.type.replace("plutus", "") as PlutusScript["version"],
  } : core.fromNativeScript(core.deserializeNativeScript(ref.bytes)));
  return {
    input: { txHash: entry.tx_hash, outputIndex: entry.tx_index },
    output: {
      address,
      amount: [
        { unit: "lovelace", quantity: entry.value.toString() },
        ...entry.asset_list.map(asset => ({ unit: asset.policy_id + asset.asset_name, quantity: asset.quantity.toString() })),
      ],
      dataHash: entry.datum_hash ?? undefined,
      plutusData: entry.inline_datum?.bytes,
      scriptHash: ref?.hash,
      scriptRef: refScript ? core.toScriptRef(refScript).toCbor().toString() : undefined,
    },
  };
}

export class KoiosPreprodProvider extends KoiosProvider {
  constructor(token?: string, signal?: AbortSignal) {
    if (token) super("preprod", token);
    else super("preprod");
    // Mesh 2.0.1 does not expose request options for its Koios transport.
    const transport = Object.getOwnPropertyDescriptor(this, "_axiosInstance")?.value;
    if (!transport?.defaults || !transport.interceptors?.request || !transport.interceptors?.response) {
      throw new Error("This Mesh version cannot configure Koios request deadlines.");
    }
    transport.defaults.timeout = REQUEST_TIMEOUT_MS;
    const autoDns = signal && !process.env.DWELT_CHAIN_DOH;
    if (process.env.DWELT_CHAIN_DOH === "1" || (autoDns && Date.now() < retrySystemDnsAt)) {
      const lookup = publisherDnsLookup();
      koiosAgent ??= new Agent({
        keepAlive: true, rejectUnauthorized: true,
        lookup(hostname, options, callback) {
          if (hostname !== KOIOS_HOST) {
            callback(Object.assign(new Error("DNS over HTTPS is only available for Koios Preprod."), { code: "ENOTFOUND" }), "");
            return;
          }
          lookup(hostname, options, callback);
        },
      });
      transport.defaults.httpsAgent = koiosAgent;
      transport.defaults.maxRedirects = 0;
    }
    transport.interceptors.request.use((request: { signal?: AbortSignal }) => {
      request.signal ??= signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      return request;
    });
    // Mesh's browser-only error formatting can obscure Node transport errors.
    transport.interceptors.response.use(undefined, (error: RequestFailure) => {
      if (autoDns && (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN")) {
        retrySystemDnsAt = transport.defaults.httpsAgent ? 0 : Date.now() + 60_000;
      }
      throw { code: error.code, message: error.message, status: error.response?.status, data: error.response?.data };
    });
  }

  override async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const rows = await this.post("address_info", { _addresses: [address] });
    if (!Array.isArray(rows)) throw new Error("Koios returned invalid Preprod address data.");
    const entries = rows.flatMap((row: { utxo_set: AddressOutput[] }) => row.utxo_set);
    const utxos = entries.map(entry => addressOutput(address, entry));
    return asset === undefined ? utxos : utxos.filter(utxo => utxo.output.amount.some(amount => amount.unit === asset));
  }

  override async get(path: string): Promise<any> {
    if (path === "blocks/latest") {
      const rows = await super.get("tip");
      const tip = Array.isArray(rows) ? rows[0] : undefined;
      if (!tip) throw new Error("Koios did not return a Preprod chain tip.");
      return { slot: tip.abs_slot, time: tip.block_time };
    }

    const url = new URL(path, `https://${KOIOS_HOST}/`);
    const asset = /^\/assets\/([0-9a-f]{56})([0-9a-f]{0,64})\/transactions$/.exec(url.pathname);
    if (!asset) return super.get(path);

    const count = Number(url.searchParams.get("count") ?? 100);
    const page = Number(url.searchParams.get("page") ?? 1);
    if (!Number.isSafeInteger(count) || count < 1 || count > 100 ||
        !Number.isSafeInteger(page) || page < 1 || page > Math.floor(Number.MAX_SAFE_INTEGER / count)) {
      throw new Error("Invalid Koios asset history pagination.");
    }
    const order = url.searchParams.get("order") === "asc" ? "asc" : "desc";
    const query = new URLSearchParams({
      _asset_policy: asset[1], _asset_name: asset[2], _history: "true",
      order: `block_height.${order},tx_hash.${order}`, limit: String(count), offset: String((page - 1) * count),
    });
    return super.get(`asset_txs?${query}`);
  }
}
