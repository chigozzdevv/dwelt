import { deserializeDatum } from "@meshsdk/core";

export type PlutusData = {
  constructor?: number | bigint;
  fields?: PlutusData[];
  map?: { k: PlutusData; v: PlutusData }[];
  list?: PlutusData[];
  int?: number | bigint;
  bytes?: string;
};

export const decodeData = (cbor: string): PlutusData => deserializeDatum<PlutusData>(cbor);

export function constructorOf(data: PlutusData | undefined): number | undefined {
  const variant = data?.constructor;
  return typeof variant === "number" || typeof variant === "bigint" ? Number(variant) : undefined;
}

export function fieldsOf(data: PlutusData | undefined, variant: number, length: number): PlutusData[] {
  if (constructorOf(data) !== variant || data!.fields?.length !== length) {
    throw new Error(`Expected Plutus constructor ${variant} with ${length} fields.`);
  }
  return data!.fields!;
}

export function asInt(data: PlutusData | undefined): bigint {
  const value = data?.int;
  if (typeof value !== "bigint" && (typeof value !== "number" || !Number.isSafeInteger(value))) {
    throw new Error("Expected a Plutus integer.");
  }
  return BigInt(value);
}

export function asBytes(data: PlutusData | undefined): string {
  if (typeof data?.bytes !== "string") throw new Error("Expected a Plutus byte string.");
  return data.bytes;
}
