export function feedSources<S>(primary: S, backup?: S, canRetry = providerUnavailable) {
  let retryBackupAt = 0;
  return async <T>(read: (source: S) => Promise<T>): Promise<T> => {
    if (backup === undefined) return read(primary);
    try {
      return await read(primary);
    } catch (error) {
      if (!canRetry(error) || Date.now() < retryBackupAt) throw error;
      try {
        return await read(backup);
      } catch (second) {
        if (cooldown.has(providerFailure(second) ?? "")) retryBackupAt = Date.now() + 60_000;
        if (!canRetry(second)) throw second;
        throw new AggregateError([error, second], "Both Preprod providers failed. Retrying the primary.");
      }
    }
  };
}

const transportCodes = new Set([
  "EAI_AGAIN", "ENOTFOUND", "ETIMEDOUT", "ECONNABORTED", "ECONNRESET", "ECONNREFUSED", "ERR_CANCELED",
  "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "ERR_NETWORK", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET",
]);

export function providerFailure(error: unknown): string | undefined {
  if (typeof error === "string") {
    try { return providerFailure(JSON.parse(error)); } catch { return; }
  }
  if (!error || typeof error !== "object") return;
  if ("status" in error && typeof error.status === "number") {
    if ([401, 403, 408, 425, 429].includes(error.status) || error.status >= 500) return "HTTP " + error.status;
    return;
  }
  if ("code" in error && typeof error.code === "string" && transportCodes.has(error.code)) return error.code;
  if (error instanceof ReferenceError && error.message === "XMLHttpRequest is not defined") return "ERR_NETWORK";
  if (error instanceof Error && error.name === "TimeoutError") return "ETIMEDOUT";
  if (error instanceof TypeError && error.message === "fetch failed") return providerFailure(error.cause);
}

export function providerUnavailable(error: unknown): boolean {
  return providerFailure(error) !== undefined;
}

const cooldown = new Set(["HTTP 401", "HTTP 403", "HTTP 429"]);

async function timedRead<T>(read: (signal: AbortSignal) => Promise<T>, ms: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("Provider timeout"), { code: "ETIMEDOUT" })), ms);
  });
  try {
    return await Promise.race([read(controller.signal), timeout]);
  } finally {
    clearTimeout(timer!);
    controller.abort();
  }
}

export function liveSources<S>(sources: readonly S[], report?: (source: S, reason: string) => void) {
  const providers = sources.map(source => ({ source, retryAt: 0 }));
  return async <T>(read: (source: S, signal: AbortSignal) => Promise<T>): Promise<T> => {
    const deadline = Date.now() + 17_000;
    let lastError: unknown = new Error("No provider is ready for this read.");
    for (const delay of [0, 600, 1_800, 4_000]) {
      if (Date.now() + delay >= deadline || !providers.some(p => p.retryAt <= Date.now())) break;
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      for (const provider of providers) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw lastError;
        if (provider.retryAt > Date.now()) continue;
        try {
          return await timedRead(signal => read(provider.source, signal), Math.min(6_000, remaining));
        } catch (error) {
          const reason = providerFailure(error);
          if (!reason) throw error;
          if (cooldown.has(reason)) provider.retryAt = Date.now() + 60_000;
          report?.(provider.source, reason);
          lastError = error;
        }
      }
    }
    throw lastError;
  };
}

export function shareFeedRead<T>(read: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => pending ??= read().finally(() => { pending = undefined; });
}
