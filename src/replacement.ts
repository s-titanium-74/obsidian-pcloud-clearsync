import { SafeError } from "./errors";
import { validatePath, version } from "./paths";
import type { Version } from "./types";
import { isRecord } from "./validation";

export interface Replacement {
    // 1 moves the original aside. 2 keeps a copy while Vault.process writes in place.
    format: 1 | 2;
    id: string;
    path: string;
    before: Version;
    after: Version;
}

export function siblings(path: string, id: string) {
    const parent = path.substring(0, path.lastIndexOf("/") + 1);
    return { stage: parent + ".clearsync-stage-" + id, aside: parent + ".clearsync-old-" + id };
}

function valid(value: unknown): value is Version {
    return isRecord(value) && typeof value.hash === "string" && /^[a-f0-9]{64}$/.test(value.hash)
        && typeof value.size === "number" && Number.isSafeInteger(value.size) && value.size >= 0
        && (value.mtime === null || Number.isFinite(value.mtime));
}

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

export async function encodeRecord(record: Replacement): Promise<Uint8Array> {
    const checksum = (await version(encode(record), null)).hash;
    return encode({ ...record, checksum });
}

export async function decodeRecord(data: Uint8Array): Promise<Replacement> {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    if (isRecord(parsed) && (parsed.format === 1 || parsed.format === 2) && typeof parsed.path === "string"
        && typeof parsed.id === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(parsed.id)
        && valid(parsed.before) && valid(parsed.after)) {
        validatePath(parsed.path);
        const { path, id, before, after } = parsed;
        const record: Replacement = { format: parsed.format, id, path, before, after };
        const expected = await encodeRecord(record);
        if (expected.length === data.length && expected.every((byte, i) => data[i] === byte)) return record;
    }
    throw new SafeError("The local replacement record is damaged. Preserve all files and check recovery instructions.");
}
