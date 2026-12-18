import type { Region } from "./types";

import { SafeError } from "./errors";
export { SafeError as ApiError };

const hosts: Record<Region, string> = { US: "api.pcloud.com", EU: "eapi.pcloud.com" };
type Endpoint = "oauth2_token" | "userinfo" | "listfolder" | "stat" |
  "getfilelink" | "createfolder" | "uploadfile" | "renamefile" | "deletefile";

export async function request<T>(url: string, init: RequestInit, signal: AbortSignal,
  consume: (response: Response) => Promise<T>, timeout = 120_000): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = setTimeout(cancel, timeout);
  try {
    if (controller.signal.aborted) throw new SafeError("Request cancelled.");
    const response = await fetch(url, {
      ...init, signal: controller.signal, credentials: "omit", redirect: "error",
      referrerPolicy: "no-referrer", cache: "no-store",
    });
    const result = await consume(response);
    if (controller.signal.aborted) throw new SafeError("Request cancelled or timed out.");
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw new SafeError("Request cancelled or timed out.");
    if (error instanceof SafeError) throw error;
    throw new SafeError("pCloud transport or response failed. Check connectivity and retry.");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export async function post<T>(region: Region, endpoint: Endpoint,
  fields: Record<string, string> | FormData, signal: AbortSignal, timeout?: number): Promise<T> {
  if (region !== "US" && region !== "EU") throw new SafeError("Unsupported pCloud region.");
  return request("https://" + hosts[region] + "/" + endpoint,
    { method: "POST", body: fields instanceof FormData ? fields : new URLSearchParams(fields) },
    signal, async (response) => {
      const payload = await response.json();
      if (!response.ok || payload?.result !== 0) {
        const result = Number.isSafeInteger(payload?.result) ? ", pCloud result " + payload.result : "";
        throw new SafeError(endpoint + " failed (HTTP " + response.status + result + ").");
      }
      return payload as T;
    }, timeout);
}
