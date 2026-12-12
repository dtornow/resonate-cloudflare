const MAX_ID_LENGTH = 256;
export const MAX_BODY = 1_000_000;

const encoder = new TextEncoder();
const NAMESPACE = new Uint8Array([
  0x6b, 0xa7, 0xb8, 0x10, 0x9d, 0xad, 0x11, 0xd1,
  0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8,
]);

export function originOf(id: string): string {
  const i = id.indexOf(":");
  return i === -1 ? id : id.slice(0, i);
}

export function joinId(ancestor: string, segment: string): string {
  return `${ancestor}${ancestor.includes(":") ? "." : ":"}${segment}`;
}

export function parentOf(id: string): string | undefined {
  const colon = id.indexOf(":");
  if (colon === -1) return undefined;
  const dot = id.lastIndexOf(".");
  return dot > colon + 1 ? id.slice(0, dot) : id.slice(0, colon);
}

export function isValidId(id: string): boolean {
  if (id.length === 0 || id === "." || id === ".." || id.includes("\0")) return false;
  if (id.split(":").length > 2 || id.startsWith(":") || id.endsWith(":")) return false;
  const colon = id.indexOf(":");
  const origin = colon === -1 ? id : id.slice(0, colon);
  if (origin === "." || origin === "..") return false;
  if (colon !== -1) {
    const path = id.slice(colon + 1);
    if (path.startsWith(".") || path.endsWith(".") || path.includes("..")) return false;
  }
  return encoder.encode(id).byteLength <= MAX_ID_LENGTH;
}

export function isValidRootId(id: string): boolean {
  return isValidId(id) && !id.includes(":");
}

export function parseId(raw: string): string | null {
  try {
    const id = decodeURIComponent(raw);
    return isValidId(id) ? id : null;
  } catch {
    return null;
  }
}

export async function uuidv5(name: string): Promise<string> {
  const bytes = encoder.encode(name);
  const input = new Uint8Array(NAMESPACE.length + bytes.length);
  input.set(NAMESPACE);
  input.set(bytes, NAMESPACE.length);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", input)).slice(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
