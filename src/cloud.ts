import { isList } from "./validation";
import { getContent, post, postContentLink, request, httpFailure, ApiError, RequestFailure, type NativeDownload } from "./api";
import { pool, serial } from "./pool";
import { checkSignal, excluded, registerPath, same, validatePath, version } from "./paths";
import type { Root, Session, Snapshot, Store, Version, ScanCache } from "./types";
import { matchesChecksums } from "./checksum";

interface Entry {
  name: string;
  isfolder: boolean;
  folderid?: number;
  fileid?: number;
  parentfolderid?: number;
  size?: number;
  modified?: string;
  hash?: string;
  contents?: Entry[];
  isdeleted?: boolean;
  deletedfileid?: string | number;
}

type Metadata = { metadata: Entry };
const validId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function validContentHost(host: unknown): host is string {
  return typeof host === "string" && host.length <= 253 &&
    host.toLowerCase().endsWith(".pcloud.com") &&
    host.split(".").every(label => label.length > 0 && label.length <= 63 &&
      !/[^a-z0-9-]/i.test(label) && !label.startsWith("-") && !label.endsWith("-"));
}

function verifyEntry(entry: Entry, parent: number): void {
  if (!entry || entry.parentfolderid !== parent || entry.isdeleted ||
      typeof entry.name !== "string" || !entry.name || entry.name.includes("/") ||
      typeof entry.isfolder !== "boolean" ||
      (entry.isfolder ? !validId(entry.folderid) : !validId(entry.fileid) || !validId(entry.size))) {
    throw new ApiError("Invalid pCloud folder listing.");
  }
}

function verifyFolder(metadata: Entry, id: number, discoverRoot = false):
  { id: number; contents: Entry[] } {
  if (!metadata || !validId(metadata.folderid) ||
      (metadata.folderid !== id && !(discoverRoot && id === 0)) ||
      metadata.isfolder !== true || metadata.isdeleted ||
      !Array.isArray(metadata.contents)) {
    throw new ApiError("pCloud returned an incomplete folder listing.");
  }
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const entry of metadata.contents) {
    verifyEntry(entry, metadata.folderid);
    const identity = entry.isfolder ? "d" + entry.folderid : "f" + entry.fileid;
    if (ids.has(identity) || names.has(entry.name)) throw new ApiError("Duplicate pCloud folder entries.");
    ids.add(identity);
    names.add(entry.name);
  }
  return { id: metadata.folderid, contents: metadata.contents };
}

function mtime(entry: Entry): number | null {
  const timestamp = Date.parse(entry.modified ?? "");
  return Number.isFinite(timestamp) ? timestamp : null;
}

function equalEntry(before: Entry, after: Entry): boolean {
  return before.fileid === after.fileid && before.parentfolderid === after.parentfolderid &&
    before.name === after.name && before.size === after.size &&
    before.hash === after.hash && before.modified === after.modified && after.isfolder === false && !after.isdeleted;
}

function cacheKey(entry: Entry): string | null {
  if (typeof entry.hash !== "string" || !/^(?:0|[1-9]\d{0,19})$/.test(entry.hash) ||
      BigInt(entry.hash) > 18446744073709551615n || typeof entry.modified !== "string" ||
      mtime(entry) === null) return null;
  return JSON.stringify([entry.fileid, entry.parentfolderid, entry.size, entry.modified, entry.hash]);
}

// Browsers allow six connections per host.
const parallelDownloads = 6;
const parallelBytes = 24 * 1024 * 1024;

export class Cloud implements Store {
  cacheHits = 0;
  private checksumsUnavailable = false;
  private applying = false;
  private readonly scanned = new Map<string, Entry>();
  private readonly recent = new Map<string, { key: string; data: Uint8Array }>();
  private recentBytes = 0;
  // Files being applied are already in memory, whatever their size.
  private readonly active = new Map<string, { key: string; data: Uint8Array }>();
  private readonly creating = serial();

  beginApply(): void {
    this.applying = true;
  }

  endApply(): void {
    this.applying = false;
    this.scanned.clear();
    this.recent.clear();
    this.recentBytes = 0;
    this.active.clear();
  }

  release(path: string): void {
    this.active.delete(path);
    const saved = this.recent.get(path);
    if (!saved) return;
    this.recent.delete(path);
    this.recentBytes -= saved.data.byteLength;
  }

  // Only retain small, verified scan downloads until apply finishes their file.
  private remember(path: string, key: string | null, data: Uint8Array): void {
    if (!key || this.recent.size >= 256 || this.recent.has(path) ||
        this.recentBytes + data.byteLength > 8 * 1024 * 1024) return;
    this.recent.set(path, { key, data: data.slice() });
    this.recentBytes += data.byteLength;
  }

  constructor(private readonly session: Session, private readonly root: Root,
    private readonly omit: (path: string) => boolean = excluded,
    private readonly nativeDownload?: NativeDownload,
    private readonly cache: ScanCache = new Map()) {
    if (!validId(root.id)) throw new ApiError("Invalid sync root ID.");
  }

  private call<T>(method: Parameters<typeof post>[1], fields: Record<string, string>, signal: AbortSignal) {
    return post<T>(this.session.region, method, { ...fields, access_token: this.session.token }, signal);
  }

  private async listFolder(id: number, signal: AbortSignal, discoverRoot = false):
    Promise<{ id: number; contents: Entry[] }> {
    const { metadata } = await this.call<Metadata>("listfolder", { folderid: String(id) }, signal);
    return verifyFolder(metadata, id, discoverRoot);
  }

  private async list(id: number, signal: AbortSignal): Promise<Entry[]> {
    return (await this.listFolder(id, signal)).contents;
  }

  private static childFolders(root: Root, entries: Entry[]): Root[] {
    return entries.filter(entry => entry.isfolder)
      .map(entry => ({ id: entry.folderid!, path: root.path.replace(/\/$/, "") + "/" + entry.name }));
  }

  private static validateFolderName(name: string) {
    if (name.includes("/") || name.trim() !== name || excluded(name)) {
      throw new ApiError("Enter one visible folder name without surrounding spaces or slashes.");
    }
    validatePath(name);
  }

  static async discover(session: Session, signal: AbortSignal, vaultName?: string):
    Promise<{ root: Root; children: Root[]; suggestion?: { name: string; existing?: Root } }> {
    const cloud = new Cloud(session, { id: 0, path: "/" });
    // For an app-folder grant pCloud resolves the virtual root to its real folder ID.
    const listing = await cloud.listFolder(0, signal, true);
    const root = { id: listing.id, path: "/" };
    const children = Cloud.childFolders(root, listing.contents);
    if (vaultName) {
      // The complete listing also catches files and case aliases hidden from the picker.
      try {
        Cloud.validateFolderName(vaultName);
        const match = cloud.find(listing.contents, vaultName);
        if (!match) return { root, children, suggestion: { name: vaultName } };
        if (match.isfolder && match.folderid && match.folderid !== root.id) {
          const existing = { id: match.folderid, path: "/" + vaultName };
          return { root, children, suggestion: { name: vaultName, existing } };
        }
      } catch {
        // An unsafe name or ambiguous match must leave manual navigation available.
      }
    }
    return { root, children };
  }

  async folders(signal: AbortSignal): Promise<Root[]> {
    return Cloud.childFolders(this.root, await this.list(this.root.id, signal));
  }

  async createFolder(name: string, signal: AbortSignal): Promise<Root> {
    checkSignal(signal);
    Cloud.validateFolderName(name);
    const parent = this.root.id;
    if (this.find(await this.list(parent, signal), name)) {
      throw new ApiError("This name is already in use. Open the existing folder or choose another name.");
    }
    checkSignal(signal);
    const { metadata } = await this.call<Metadata>("createfolder", { folderid: String(parent), name }, signal);
    checkSignal(signal);
    verifyEntry(metadata, parent);
    if (!metadata.isfolder || metadata.name !== name || !metadata.folderid || metadata.folderid === parent) {
      throw new ApiError("Could not verify the new folder. Reopen the picker to check pCloud.");
    }
    return Cloud.childFolders(this.root, [metadata])[0];
  }

  private async fetchBytes(entry: Entry, signal: AbortSignal): Promise<Uint8Array> {
    type ContentLink = { hosts?: unknown; path?: unknown };
    const fields = { fileid: String(entry.fileid), skipfilename: "1" };
    const result = this.nativeDownload
      ? await postContentLink<ContentLink>(this.session.region, this.nativeDownload,
        { ...fields, access_token: this.session.token }, signal)
      : await this.call<ContentLink>("getfilelink", fields, signal);
    if (!isList(result.hosts) || typeof result.path !== "string" ||
        !result.path.startsWith("/") || result.path.startsWith("//") || /[\\\r\n#]/.test(result.path)) {
      throw new ApiError("Invalid pCloud content link.");
    }
    const host = result.hosts.find(validContentHost);
    if (typeof host !== "string") throw new ApiError("Unsupported pCloud content host.");
    const url = "https://" + host + result.path;
    const data = this.nativeDownload
      ? await getContent(url, this.nativeDownload, signal)
      : await request(url, { method: "GET" }, signal, async response => {
        if (!response.ok) throw httpFailure("pCloud content download failed (HTTP " + response.status + ").", response.status);
        return new Uint8Array(await response.arrayBuffer());
      });
    if (data.byteLength !== entry.size) throw new ApiError("Incomplete pCloud file download.");
    return data;
  }

  private async download(entry: Entry, signal: AbortSignal): Promise<Uint8Array> {
    const data = await this.fetchBytes(entry, signal);
    const { metadata } = await this.call<Metadata>("stat", { fileid: String(entry.fileid) }, signal);
    if (!metadata || !equalEntry(entry, metadata)) throw new ApiError("pCloud file changed during download.");
    return data;
  }

  private async collect(signal: AbortSignal, recursiveRoot?: Entry[]) {
    const snapshot: Snapshot = new Map();
    const folders = new Set<number>([this.root.id]);
    const files = new Set<number>();
    const pending: { path: string; entry: Entry; key: string | null }[] = [];
    let incomplete = false;
    const walk = async (id: number, prefix: string, included: boolean, children?: Entry[]): Promise<void> => {
      checkSignal(signal);
      const entries = children ?? await this.list(id, signal);
      for (const entry of entries) {
        checkSignal(signal);
        const path = prefix + entry.name;
        const eligible = included && !excluded(path) && !this.omit(path);
        if (eligible) registerPath(snapshot, path, entry.isfolder);
        if (entry.isfolder) {
          if (folders.has(entry.folderid!)) throw new ApiError("Repeated pCloud folder identity.");
          folders.add(entry.folderid!);
          if (children && entry.contents === undefined) {
            // The provider ignored or only partially applied recursive=1.
            incomplete = true;
          } else if (children || eligible) {
            const contents = children ? verifyFolder(entry, entry.folderid!).contents : undefined;
            await walk(entry.folderid!, path + "/", eligible, contents);
          }
        } else {
          if (files.has(entry.fileid!)) throw new ApiError("Repeated pCloud file identity.");
          files.add(entry.fileid!);
          if (children && entry.contents !== undefined) throw new ApiError("Invalid pCloud file listing.");
          if (eligible) pending.push({ path, entry, key: cacheKey(entry) });
        }
      }
    };
    await walk(this.root.id, "", true, recursiveRoot);
    return { snapshot, pending, incomplete, recursive: recursiveRoot !== undefined };
  }

  private async scanListing(signal: AbortSignal) {
    let recursive: Metadata;
    try {
      recursive = await this.call<Metadata>("listfolder", { folderid: String(this.root.id), recursive: "1" }, signal);
    } catch (error) {
      checkSignal(signal);
      if (!(error instanceof RequestFailure)) throw error;
      return this.collect(signal);
    }
    // Validate the root and every supplied child before allowing fallback.
    // Only missing expansion permits a fresh traversal of the root.
    const root = verifyFolder(recursive.metadata, this.root.id);
    const tree = await this.collect(signal, root.contents);
    return tree.incomplete ? this.collect(signal) : tree;
  }

  async scan(signal: AbortSignal): Promise<Snapshot> {
    this.cacheHits = 0;
    this.scanned.clear();
    const versions: Snapshot = new Map();
    try {
      const { snapshot, pending, recursive } = await this.scanListing(signal);
      // For dense misses a second tree verifies all downloaded identities at once.
      // Keep per-file stat for sparse scans, fallback trees and all mutation checks.
      const misses = pending.reduce((n, file) => n + Number(this.cache.get(file.path)?.key !== file.key), 0);
      const verifyTree = recursive && misses >= 16 && misses * 2 >= pending.length &&
        pending.every(file => file.key !== null);
      const downloads: { path: string; entry: Entry; size: number }[] = [];
      for (const { path, entry, key } of pending) {
        const cached = this.cache.get(path);
        if (key !== null && cached?.key === key) {
          this.cacheHits++;
          versions.set(path, cached.version);
        } else downloads.push({ path, entry, size: entry.size! });
      }
      // Digests and downloads hold complete buffers, so large files run alone.
      await pool(downloads, parallelDownloads, parallelBytes, signal, async ({ path, entry }, active) => {
        const bytes = verifyTree ? await this.fetchBytes(entry, active) : await this.download(entry, active);
        const result = await version(bytes, mtime(entry));
        checkSignal(active);
        versions.set(path, result);
        this.remember(path, cacheKey(entry), bytes);
      });
      checkSignal(signal);
      if (verifyTree) {
        const latest = await this.scanListing(signal);
        const byPath = new Map(latest.pending.map(file => [file.path, file.entry]));
        if (byPath.size !== pending.length || pending.some(({ path, entry }) => {
          const current = byPath.get(path);
          return !current || !equalEntry(entry, current);
        })) throw new ApiError("pCloud files changed during download. Retry with a fresh preview.");
        checkSignal(signal);
      }
      // A rename can change listing order without changing any cache key.
      // Keep a complete cache in its persisted order to avoid a redundant write.
      const reuse = this.cacheHits === pending.length && this.cache.size === pending.length;
      if (!reuse) this.cache.clear();
      for (const { path, key, entry } of pending) {
        if (this.applying) this.scanned.set(path, entry);
        const verified = versions.get(path)!;
        snapshot.set(path, { ...verified });
        if (!reuse && key !== null) this.cache.set(path, { key, version: verified });
      }
      return snapshot;
    } catch (error) {
      // Cancellation says nothing about earlier verified entries. Without them, a
      // local scan error would make the next preview download every file again.
      if (!signal.aborted) this.cache.clear();
      this.endApply();
      throw error;
    }
  }

  private find(entries: Entry[], name: string): Entry | undefined {
    // A mismatched spelling must never be treated as an absent file.
    const canonical = (value: string) => value.normalize("NFC").toUpperCase();
    const matches = entries.filter(entry => canonical(entry.name) === canonical(name));
    if (matches.length > 1 || (matches.length === 1 && matches[0].name !== name)) {
      throw new ApiError("Colliding pCloud paths.");
    }
    return matches[0];
  }

  // Parallel uploads can need the same new folder. Look again once it is this call's turn.
  private createSubfolder(parent: number, name: string, signal: AbortSignal): Promise<Entry> {
    return this.creating(async () => {
      checkSignal(signal);
      let entry = this.find(await this.list(parent, signal), name);
      if (!entry) {
        await this.call<Metadata>("createfolder", { folderid: String(parent), name }, signal);
        entry = this.find(await this.list(parent, signal), name);
      }
      if (!entry) throw new ApiError("Could not establish pCloud subfolder.");
      return entry;
    });
  }

  private async locate(path: string, signal: AbortSignal, create = false, staged?: Entry):
    Promise<{ parent: number; name: string; entry: Entry | undefined } | null> {
    validatePath(path);
    if (excluded(path) || this.omit(path)) throw new ApiError("Excluded sync path.");
    const segments = path.split("/");
    const name = segments.pop()!;
    let parent = this.root.id;
    const visited = new Set<number>();
    for (const segment of segments) {
      if (visited.has(parent)) throw new ApiError("Repeated pCloud folder identity.");
      visited.add(parent);
      let entry = this.find(await this.list(parent, signal), segment);
      if (!entry && create) {
        entry = await this.createSubfolder(parent, segment, signal);
      }
      if (!entry) return null;
      if (!entry.isfolder) throw new ApiError("pCloud file blocks a sync folder.");
      parent = entry.folderid!;
    }
    if (visited.has(parent)) throw new ApiError("Repeated pCloud folder identity.");
    const entries = await this.list(parent, signal);
    if (staged) {
      const current = this.find(entries, staged.name);
      if (!current || !equalEntry(staged, current)) throw new ApiError("Staged pCloud upload changed.");
    }
    const entry = this.find(entries, name);
    if (entry?.isfolder) throw new ApiError("pCloud folder blocks a sync file.");
    return { parent, name, entry };
  }

  async read(path: string, signal: AbortSignal, preliminary = false): Promise<Uint8Array | null> {
    checkSignal(signal);
    const entry = this.applying && preliminary ? this.scanned.get(path) : (await this.locate(path, signal))?.entry;
    if (!entry) return null;
    if (!this.applying) return this.download(entry, signal);
    const key = cacheKey(entry);
    const saved = this.recent.get(path);
    if (saved && saved.key === key) return saved.data.slice();
    const held = this.active.get(path);
    if (held && held.key === key) return held.data;
    this.active.delete(path);
    const data = await this.download(entry, signal);
    // Share this buffer instead of copying a large file. The engine hashes every read.
    if (key !== null) this.active.set(path, { key, data });
    return data;
  }

  private async recheck(path: string, expected: Version | undefined, signal: AbortSignal, create = false, staged?: Entry) {
    const target = await this.locate(path, signal, create, staged);
    const entry = target?.entry;
    const cached = this.applying && this.cache.get(path);
    if (cached && entry && expected) {
      const key = cacheKey(entry);
      if (key !== null) {
        if (cached.key !== key || !same(cached.version, expected)) {
          throw new ApiError("pCloud target changed since planning.");
        }
        return target;
      }
    }
    const actual = entry ? await version(await this.download(entry, signal), mtime(entry)) : undefined;
    if (!same(actual, expected)) throw new ApiError("pCloud target changed since planning.");
    return target;
  }

  // The checksums in an upload response are undocumented, so ask once if they are missing.
  private async attest(reported: unknown, staged: Entry, data: Uint8Array, sha256: string,
    signal: AbortSignal): Promise<boolean | undefined> {
    const inline = isList(reported) && reported.length === 1 ? reported[0] : undefined;
    const result = await matchesChecksums(inline, data, sha256);
    if (result !== undefined || this.checksumsUnavailable) return result;
    try {
      const response = await post<Metadata>(this.session.region, "checksumfile",
        { fileid: String(staged.fileid), access_token: this.session.token }, signal, 20_000);
      // A file that changed meanwhile fails the recheck before the rename.
      if (!response.metadata || !equalEntry(staged, response.metadata)) return undefined;
      const checked = await matchesChecksums(response, data, sha256);
      if (checked !== undefined) return checked;
    } catch {
      checkSignal(signal);
    }
    // The next scan reads the file back. Do not repeat a useless request for every file.
    this.checksumsUnavailable = true;
    return undefined;
  }

  async write(path: string, data: Uint8Array, expected: Version | undefined, signal: AbortSignal): Promise<"verified"> {
    // Resolve the parent once before staging. Never create missing ancestors for an overwrite.
    const target = await this.recheck(path, expected, signal, !expected);
    if (!target) throw new ApiError("Could not establish pCloud target folder.");
    const stage = ".clearsync-stage-" + crypto.randomUUID();
    const body = new FormData();
    body.append("access_token", this.session.token);
    body.append("folderid", String(target.parent));
    body.append("nopartial", "1");
    body.append("renameifexists", "1");
    body.append("file", new Blob([new Uint8Array(data)]), stage);
    const uploaded = await post<{ metadata?: Entry[]; checksums?: unknown }>(this.session.region, "uploadfile", body, signal);
    if (!Array.isArray(uploaded.metadata) || uploaded.metadata.length !== 1) {
      throw new ApiError("Invalid staged pCloud upload response.");
    }
    const staged = uploaded.metadata[0];
    verifyEntry(staged, target.parent);
    if (staged.name !== stage || staged.isfolder) throw new ApiError("Unexpected staged pCloud file.");
    const fast = this.applying && cacheKey(staged) !== null;
    const intended = await version(data, null);
    if (staged.size !== data.byteLength ||
        (!fast && !same(await version(await this.download(staged, signal), null), intended))) {
      throw new ApiError("Staged pCloud upload failed verification.");
    }
    const attested = fast ? await this.attest(uploaded.checksums, staged, data, intended.hash, signal) : undefined;
    if (attested === false) throw new ApiError("Staged pCloud upload failed verification.");
    const current = await this.recheck(path, expected, signal, false, fast ? staged : undefined);
    if (!current || current.parent !== target.parent) throw new ApiError("pCloud target folder changed.");
    try {
      const { metadata } = await this.call<Metadata>("renamefile", {
        fileid: String(staged.fileid), tofolderid: String(target.parent), toname: target.name,
      }, signal);
      if (!metadata || metadata.fileid !== staged.fileid || metadata.name !== target.name ||
          metadata.parentfolderid !== target.parent || metadata.isfolder || metadata.isdeleted ||
          (metadata.size !== undefined && metadata.size !== staged.size) ||
          (fast && metadata.hash !== undefined && metadata.hash !== staged.hash) ||
          (metadata.deletedfileid == null ? undefined : String(metadata.deletedfileid)) !==
            (current.entry ? String(current.entry.fileid) : undefined)) {
        throw new ApiError("Unexpected pCloud atomic replacement result. Replan before retrying.");
      }
      const installed = await this.locate(path, signal);
      const entry = installed?.entry;
      if (!entry || entry.fileid !== staged.fileid || entry.parentfolderid !== target.parent) {
        throw new ApiError("pCloud replacement identity changed. Replan before retrying.");
      }
      if (fast && cacheKey(entry) !== null) {
        if (entry.hash !== staged.hash || entry.size !== staged.size) {
          throw new ApiError("pCloud replacement failed verification.");
        }
        checkSignal(signal);
        // The provider hash links the two names. Only a matching checksum ties them to our bytes.
        const key = cacheKey(entry);
        if (attested && key !== null && key === cacheKey(staged)) {
          this.cache.set(path, { key, version: { ...intended, mtime: mtime(entry) } });
        } else this.cache.delete(path);
        return "verified";
      }
      const actual = await version(await this.download(entry, signal), mtime(entry));
      if (!same(actual, intended)) throw new ApiError("pCloud replacement failed verification.");
      checkSignal(signal);
      const key = cacheKey(entry);
      if (key !== null) this.cache.set(path, { key, version: actual });
      else this.cache.delete(path);
    } catch (error) {
      // A timeout can leave the commit outcome unknown.
      this.cache.delete(path);
      throw error;
    }
    return "verified";
  }

  async remove(path: string, expected: Version, signal: AbortSignal): Promise<"verified"> {
    const current = await this.recheck(path, expected, signal);
    if (!current?.entry) throw new ApiError("pCloud file disappeared.");
    this.cache.delete(path);
    await this.call<Metadata>("deletefile", { fileid: String(current.entry.fileid) }, signal);
    const remaining = await this.locate(path, signal);
    if (remaining?.parent !== current.parent || remaining.entry) {
      throw new ApiError("pCloud deletion could not be verified.");
    }
    return "verified";
  }
}
