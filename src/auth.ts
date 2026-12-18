import { isRecord } from "./validation";
import type { App } from "obsidian";
import type { Region, Session } from "./types";
import { APP_KEY } from "./key";
import { post, ApiError } from "./api";

const KEY = "pcloud-clearsync-session";
const SESSION_MS = 5 * 60 * 1000;
const attempts = new WeakMap<App, AbortController>();

function validSession(value: unknown): value is Session {
  const saved = value as Partial<Session> | null;
  return !!saved && (saved.region === "US" || saved.region === "EU") &&
    typeof saved.account === "string" && /^\d+$/.test(saved.account) &&
    typeof saved.token === "string" && !!saved.token;
}

async function poll(region: Region, fields: Record<string, string>, signal: AbortSignal): Promise<Session> {
  const result = await post<{ access_token?: unknown; locationid?: unknown; hostname?: unknown }>(
    region, "oauth2_token", fields, signal, SESSION_MS);
  const location = region === "US" ? 1 : 2;
  if ((result.locationid != null && result.locationid !== location && result.locationid !== String(location)) ||
      (result.hostname != null && result.hostname !== (region === "US" ? "api.pcloud.com" : "eapi.pcloud.com"))) {
    throw new ApiError("Inconsistent pCloud token region.");
  }
  if (typeof result.access_token !== "string" || !result.access_token) {
    throw new ApiError("pCloud did not return an access token.");
  }
  const info = await post<{ userid?: unknown }>(region, "userinfo", { access_token: result.access_token }, signal, 20_000);
  if (typeof info.userid !== "number" || !Number.isSafeInteger(info.userid) || info.userid < 0) {
    throw new ApiError("pCloud returned an invalid account identity.");
  }
  return { region, token: result.access_token, account: String(info.userid) };
}

export class Auth {
  constructor(private readonly app: App, private readonly appKey = APP_KEY) {}

  private storage() {
    const storage = this.app.secretStorage;
    if (!storage || typeof storage.getSecret !== "function" || typeof storage.setSecret !== "function") {
      throw new ApiError("Obsidian SecretStorage is unavailable.");
    }
    return storage;
  }

  session(): Session | null {
    const storage = this.storage();
    try {
      const value = storage.getSecret(KEY);
      if (!value) return null;
      const parsed: unknown = JSON.parse(value);
      if (!isRecord(parsed)) throw new Error();
      const { appKey, session: saved } = parsed;
      if (appKey !== this.appKey) return null;
      if (!validSession(saved)) throw new Error();
      return saved;
    } catch {
      throw new ApiError("Could not read the saved pCloud credentials from SecretStorage.");
    }
  }

  async connect(signal: AbortSignal): Promise<Session> {
    const storage = this.storage();
    if (!this.appKey.trim()) throw new ApiError("The production pCloud app key is not configured.");
    if (attempts.has(this.app)) throw new ApiError("An authorization attempt is already active.");
    const attempt = new AbortController();
    const cancel = () => attempt.abort();
    if (signal.aborted) cancel();
    signal.addEventListener("abort", cancel, { once: true });
    const expiresAt = Date.now() + SESSION_MS;
    const timer = window.setTimeout(cancel, SESSION_MS);
    attempts.set(this.app, attempt);
    try {
      if (attempt.signal.aborted) throw new ApiError("Authorization cancelled.");
      const requestId = Array.from(crypto.getRandomValues(new Uint8Array(20)),
        byte => byte.toString(16).padStart(2, "0")).join("");
      const fields = { client_id: this.appKey, request_id: requestId };
      const url = new URL("https://my.pcloud.com/oauth2/authorize");
      url.search = new URLSearchParams({ ...fields, response_type: "poll_token" }).toString();
      window.open(url.href, "_blank", "noopener,noreferrer");
      const session = await Promise.any([
        poll("US", fields, attempt.signal),
        poll("EU", fields, attempt.signal),
      ]);
      if (attempt.signal.aborted || Date.now() >= expiresAt || attempts.get(this.app) !== attempt) {
        throw new ApiError("Authorization expired or cancelled. Connect again.");
      }
      try {
        const value = JSON.stringify({ appKey: this.appKey, session });
        storage.setSecret(KEY, value);
        if (storage.getSecret(KEY) !== value) throw new Error();
      } catch {
        throw new ApiError("Could not save the pCloud credentials in SecretStorage.");
      }
      return session;
    } catch (error) {
      if (attempt.signal.aborted || Date.now() >= expiresAt) {
        throw new ApiError("Authorization expired or cancelled. Connect again.");
      }
      if (error instanceof ApiError) throw error;
      if (error instanceof AggregateError) {
        const details = error.errors.map(item => item instanceof ApiError ? item.message : "Authorization failed.");
        throw new ApiError("US: " + details[0] + " EU: " + details[1]);
      }
      throw new ApiError("Could not start pCloud authorization.");
    } finally {
      attempt.abort();
      window.clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (attempts.get(this.app) === attempt) attempts.delete(this.app);
    }
  }

  disconnect(): void {
    attempts.get(this.app)?.abort();
    const storage = this.storage();
    try {
      storage.setSecret(KEY, "");
      if (storage.getSecret(KEY)) throw new Error();
    } catch {
      throw new ApiError("Could not clear the saved pCloud credentials from SecretStorage.");
    }
  }
}
