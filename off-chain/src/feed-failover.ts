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
        retryBackupAt = Date.now() + 60_000;
        if (!canRetry(second)) throw second;
        throw new AggregateError([error, second], "Both Preprod providers failed. Retrying the primary.");
      }
    }
  };
}

export function providerUnavailable(error: unknown): boolean {
  if (typeof error === "string") {
    try { return providerUnavailable(JSON.parse(error)); } catch { return false; }
  }
  if (!error || typeof error !== "object") return false;
  if ("status" in error && typeof error.status === "number") {
    return [401, 403, 408, 425, 429].includes(error.status) || error.status >= 500;
  }
  if ("code" in error && typeof error.code === "string") {
    return ["EAI_AGAIN", "ENOTFOUND", "ETIMEDOUT", "ECONNABORTED", "ECONNRESET", "ECONNREFUSED", "ERR_CANCELED"].includes(error.code);
  }
  return error instanceof ReferenceError && error.message === "XMLHttpRequest is not defined";
}

export function shareFeedRead<T>(read: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => pending ??= read().finally(() => { pending = undefined; });
}
