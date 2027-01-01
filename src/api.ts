import { isRecord } from "./validation";
import type { Region } from "./types";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";

import { SafeError } from "./errors";
export { SafeError as ApiError };
export class RequestFailure extends SafeError {}
// Throttling, a server-side error or a broken connection. Retrying may succeed.
// Timeouts and login throttling (result 4000) are excluded: retrying them costs more.
export class TransientFailure extends RequestFailure {}

export function httpFailure(message: string, status: number, code?: unknown): RequestFailure {
  const transient = status === 429 || (status >= 500 && status < 600) ||
    (typeof code === "number" && code >= 5000 && code < 6000);
  return transient ? new TransientFailure(message) : new RequestFailure(message);
}

const hosts: Record<Region, string> = { US: "api.pcloud.com", EU: "eapi.pcloud.com" };
type Endpoint = "oauth2_token" | "userinfo" | "listfolder" | "stat" |
  "getfilelink" | "checksumfile" | "createfolder" | "uploadfile" | "renamefile" | "deletefile";
type NativeResponse = Pick<RequestUrlResponse, "status" | "json" | "arrayBuffer">;
export type NativeDownload = (request: RequestUrlParam) => Promise<NativeResponse>;

export async function request<T>(url: string, init: RequestInit, signal: AbortSignal,
  consume: (response: Response) => Promise<T>, timeout = 120_000): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = window.setTimeout(cancel, timeout);
  try {
    if (controller.signal.aborted) throw new SafeError("Request cancelled.");
    // requestUrl exposes no redirect, cookie or abort controls for authenticated requests.
    const response = await fetch(url, {
      ...init, signal: controller.signal, credentials: "omit", redirect: "error",
      referrerPolicy: "no-referrer", cache: "no-store",
    });
    const result = await consume(response);
    if (controller.signal.aborted) throw new SafeError("Request cancelled or timed out.");
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw new RequestFailure("Request cancelled or timed out.");
    if (error instanceof SafeError) throw error;
    throw new TransientFailure("pCloud transport or response failed. Check connectivity and retry.");
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export async function post<T>(region: Region, endpoint: Endpoint,
  fields: Record<string, string> | FormData, signal: AbortSignal, timeout?: number): Promise<T> {
  if (region !== "US" && region !== "EU") throw new SafeError("Unsupported pCloud region.");
  return request("https://" + hosts[region] + "/" + endpoint,
    { method: "POST", body: fields instanceof FormData ? fields : new URLSearchParams(fields) },
    signal, async (response) => {
      const metadata = endpoint === "listfolder" || endpoint === "stat" || endpoint === "uploadfile" ||
        endpoint === "renamefile" || endpoint === "checksumfile";
      const body = metadata ? await response.text() : undefined;
      let payload: unknown;
      try {
        payload = body !== undefined ? parseMetadata(body) : await response.json();
      } catch (error) {
        if (error instanceof SafeError || !metadata) throw error;
        if (!response.ok) throw httpFailure("pCloud metadata request failed (HTTP " + response.status + ").", response.status);
        throw new SafeError("Invalid pCloud metadata response.");
      }
      const code = isRecord(payload) ? payload.result : undefined;
      if (!response.ok || code !== 0) {
        if (metadata && response.ok && !Number.isSafeInteger(code)) {
          throw new SafeError("Invalid pCloud metadata response.");
        }
        const result = typeof code === "number" && Number.isSafeInteger(code) ? ", pCloud result " + code : "";
        throw httpFailure(endpoint + " failed (HTTP " + response.status + result + ").", response.status, code);
      }
      return payload as T;
    }, timeout);
}

// pCloud's content hash is an unsigned 64-bit integer. Preserve its JSON
// spelling before JSON.parse can round it. Consume entire string tokens so
// field-like text inside filenames (including escaped quotes) is untouched.
function parseMetadata(body: string): unknown {
  const objects: Set<string>[] = [];
  const parsed = body.replace(/("(?:[^"\\]|\\.)*")(\s*:\s*)(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)?|"(?:[^"\\]|\\.)*"|[{}]/g,
    (token: string, key?: string, separator?: string, number?: string) => {
      if (token === "{") objects.push(new Set());
      if (token === "}") objects.pop();
      if (key === undefined) return token;
      const field: unknown = JSON.parse(key);
      if (typeof field !== "string") throw new SafeError("Invalid metadata field.");
      const fields = objects[objects.length - 1];
      if (!fields || fields.has(field)) throw new SafeError("Ambiguous pCloud metadata response.");
      fields.add(field);
      if (number === undefined) return token;
      if (field === "hash") return key + separator + JSON.stringify(number);
      // Refuse IDs and sizes that could round to plausible integer values.
      if (["fileid", "folderid", "parentfolderid", "size"].includes(field) &&
          !/^(?:0|[1-9]\d*)$/.test(number)) return key + separator + JSON.stringify(number);
      return token;
    });
  return JSON.parse(parsed);
}

async function nativeRequest<T>(native: NativeDownload, params: RequestUrlParam,
  signal: AbortSignal, consume: (response: NativeResponse) => T, timeout: number): Promise<T> {
  if (signal.aborted) throw new SafeError("Request cancelled.");
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(new SafeError("Request cancelled or timed out."));
  });
  signal.addEventListener("abort", cancel, { once: true });
  const timer = window.setTimeout(cancel, timeout);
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
    throw new TransientFailure("pCloud download transport or response failed. Check connectivity and retry.");
  } finally {
    window.clearTimeout(timer);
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
    const payload: unknown = response.json;
    const code = isRecord(payload) ? payload.result : undefined;
    if (!successfulStatus(response.status) || code !== 0) {
      const result = typeof code === "number" && Number.isSafeInteger(code) ? ", pCloud result " + code : "";
      throw httpFailure("getfilelink failed (" + describeStatus(response.status) + result + ").", response.status, code);
    }
    return payload as T;
  }, timeout);
}

export async function getContent(url: string, native: NativeDownload, signal: AbortSignal): Promise<Uint8Array> {
  return nativeRequest(native, { url, method: "GET", throw: false }, signal, response => {
    if (!successfulStatus(response.status)) {
      throw httpFailure("pCloud content download failed (" + describeStatus(response.status) + ").", response.status);
    }
    if (!(response.arrayBuffer instanceof ArrayBuffer)) throw new SafeError("Invalid pCloud download response.");
    return new Uint8Array(response.arrayBuffer);
  }, 120_000);
}
