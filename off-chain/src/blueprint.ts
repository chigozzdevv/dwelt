import { applyParamsToScript, type Data, type PlutusScript } from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

export function scriptFromBlueprint(suffix: string, parameters: Data[]): PlutusScript {
  const blueprint: Blueprint | null = bundledBlueprint;
  if (!blueprint) throw new Error("No blueprint bundled. Run `just build-on-chain` first.");
  const validator = blueprint.validators.find(
    ({ title }) => title === suffix || title.endsWith(`.${suffix}`),
  );
  if (!validator) throw new Error(`The bundled blueprint does not contain ${suffix}. Rebuild on-chain.`);
  return { code: applyParamsToScript(validator.compiledCode, parameters, "Mesh"), version: "V3" };
}
