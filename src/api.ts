import type { Region } from "./types";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";

import { SafeError } from "./errors";
export { SafeError as ApiError };

const hosts: Record<Region, string> = { US: "api.pcloud.com", EU: "eapi.pcloud.com" };
type Endpoint = "oauth2_token" | "userinfo" | "listfolder" | "stat" |
  "getfilelink" | "createfolder" | "uploadfile" | "renamefile" | "deletefile";
type NativeResponse = Pick<RequestUrlResponse, "status" | "json" | "arrayBuffer">;
export type NativeDownload = (request: RequestUrlParam) => Promise<NativeResponse>;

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

async function nativeRequest<T>(native: NativeDownload, params: RequestUrlParam,
  signal: AbortSignal, consume: (response: NativeResponse) => T, timeout: number): Promise<T> {
  if (signal.aborted) throw new SafeError("Request cancelled.");
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(new SafeError("Request cancelled or timed out."));
  });
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, timeout);
  const deadline = Date.now() + timeout;
  try {
    // Obsidian's native API exposes neither a redirect mode nor an abort signal.
    const response = await Promise.race([
      native(params),
      cancelled,
    ]);
    if (signal.aborted || Date.now() >= deadline) throw new SafeError("Request cancelled or timed out.");
    return consume(response);
  } catch (error) {
    if (error instanceof SafeError) throw error;
    throw new SafeError("pCloud download transport or response failed. Check connectivity and retry.");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

function successfulStatus(status: number): boolean {
  return Number.isSafeInteger(status) && status >= 200 && status < 300;
}

function describeStatus(status: number): string {
  return Number.isSafeInteger(status) ? "HTTP " + status : "invalid HTTP status";
}

export async function postContentLink<T>(region: Region, native: NativeDownload,
  fields: Record<string, string>, signal: AbortSignal, timeout = 20_000): Promise<T> {
  if (region !== "US" && region !== "EU") throw new SafeError("Unsupported pCloud region.");
  return nativeRequest(native, {
    url: "https://" + hosts[region] + "/getfilelink", method: "POST",
    contentType: "application/x-www-form-urlencoded", body: new URLSearchParams(fields).toString(),
    throw: false,
  }, signal, response => {
    const payload = response.json;
    if (!successfulStatus(response.status) || payload?.result !== 0) {
      const result = Number.isSafeInteger(payload?.result) ? ", pCloud result " + payload.result : "";
      throw new SafeError("getfilelink failed (" + describeStatus(response.status) + result + ").");
    }
    return payload as T;
  }, timeout);
}

export async function getContent(url: string, native: NativeDownload, signal: AbortSignal): Promise<Uint8Array> {
  return nativeRequest(native, { url, method: "GET", throw: false }, signal, response => {
    if (!successfulStatus(response.status)) {
      throw new SafeError("pCloud content download failed (" + describeStatus(response.status) + ").");
    }
    if (!(response.arrayBuffer instanceof ArrayBuffer)) throw new SafeError("Invalid pCloud download response.");
    return new Uint8Array(response.arrayBuffer);
  }, 120_000);
}
