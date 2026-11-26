/** Small HTTP helpers for the gateway: visitor network, bounded body reads, JSON responses. */

/** Request bodies above this many bytes are refused before they are read. */
export const MAX_BODY_BYTES = 320 * 1024;

/**
 * The network a visitor's limits are keyed on: an IPv4 address as it is, and an
 * IPv6 address cut to its /64, since one household or server usually holds a
 * whole /64 and could otherwise take a fresh key per address.
 */
export function visitorNetwork(ip: string | null | undefined): string {
  const value = ip?.trim();
  if (!value) return "local";
  if (!value.includes(":")) return value;
  const mapped = /^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (mapped) return mapped[1]!;
  const hextets = expandIPv6(value);
  return hextets ? `${hextets.slice(0, 4).join(":")}::/64` : value.toLowerCase();
}

/** The eight hextets of an IPv6 address (lower case, no leading zeros), or null if it does not parse. */
export function expandIPv6(ip: string): string[] | null {
  const address = ip.split("%")[0]!.toLowerCase();
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!all.every((h) => /^[0-9a-f]{1,4}$/.test(h))) return null;
  return all.map((h) => Number.parseInt(h, 16).toString(16));
}

export type BodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: number; message: string };

/** Reads a JSON body, refusing it once it passes the limit (with or without a length header). */
export async function readJson(request: Request, limit = MAX_BODY_BYTES): Promise<BodyResult> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json")
    return { ok: false, status: 415, message: "Send application/json." };
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length.trim()) || Number(length) > limit)) {
    return { ok: false, status: 413, message: "Request body too large." };
  }
  if (!request.body) return { ok: false, status: 400, message: "Missing request body." };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return { ok: false, status: 413, message: "Request body too large." };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, status: 400, message: "Body is not valid JSON." };
  }
}

export const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "cache-control": "no-store",
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS, ...headers },
  });
}

export function apiError(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

/** Constant-time comparison of two secrets (compares their SHA-256 digests). */
export async function secretsEqual(a: string, b: string): Promise<boolean> {
  const digest = async (s: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
