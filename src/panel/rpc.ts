import { RPC_MARK } from "../shared/protocol";

type RpcResponse = { ok: boolean; data?: unknown; error?: string };

export function rpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    try {
      chrome.runtime.sendMessage({ [RPC_MARK]: true, method, params }, (response: unknown) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message ?? "The extension runtime is unavailable. Reload the extension."));
          return;
        }
        const parsed = response as RpcResponse | undefined;
        if (!parsed) {
          reject(new Error("The extension runtime returned no response. Try reloading the extension."));
          return;
        }
        if (!parsed.ok) {
          reject(new Error(parsed.error ?? "The request failed."));
          return;
        }
        resolve(parsed.data as T);
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
