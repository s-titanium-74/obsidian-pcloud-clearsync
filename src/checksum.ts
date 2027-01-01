import { digest } from "./paths";
import { isRecord } from "./validation";

function read(value: unknown, length: number): string | undefined {
  return typeof value === "string" && value.length === length && /^[0-9a-f]+$/i.test(value)
    ? value.toLowerCase() : undefined;
}

// SHA-1 is the only checksum both pCloud regions return. It detects transfer errors,
// not deliberate collisions. Returns undefined when there is nothing to compare.
export async function matchesChecksums(reported: unknown, data: Uint8Array, sha256: string): Promise<boolean | undefined> {
  if (!isRecord(reported)) return undefined;
  const weak = read(reported.sha1, 40);
  const strong = read(reported.sha256, 64);
  if (strong !== undefined && strong !== sha256) return false;
  if (weak !== undefined) return weak === await digest("SHA-1", data);
  return strong === undefined ? undefined : true;
}
