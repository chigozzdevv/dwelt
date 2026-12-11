export function feedSources<S>(primary: S, backup?: S, canRetry: (error: unknown) => boolean = () => true) {
  let retryPrimaryAt = 0;
  return async <T>(read: (source: S) => Promise<T>): Promise<T> => {
    if (backup === undefined) return read(primary);
    const cooling = Date.now() < retryPrimaryAt;
    try {
      return await read(cooling ? backup : primary);
    } catch (error) {
      if (!canRetry(error)) throw error;
      if (!cooling) retryPrimaryAt = Date.now() + 30_000;
      const result = await read(cooling ? primary : backup);
      if (cooling) retryPrimaryAt = 0;
      return result;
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
