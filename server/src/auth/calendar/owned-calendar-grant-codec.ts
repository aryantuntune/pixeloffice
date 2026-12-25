import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export interface CalendarGrantSecret {
  readonly refreshToken: string;
  readonly scope?: string;
  readonly connectedAtMs: number;
}
export interface CalendarGrantBinding {
  readonly subject: string;
  readonly revision: string;
  readonly version: string;
}

export class CalendarGrantUnavailable extends Error {
  constructor() { super("Office Calendar grant storage is unavailable."); this.name = "CalendarGrantUnavailable"; }
}

function safeRecord(value: unknown): CalendarGrantSecret {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CalendarGrantUnavailable();
  const r = value as Record<string, unknown>;
  const { refreshToken, scope, connectedAtMs } = r;
  if (Object.keys(r).some(k => !["refreshToken", "scope", "connectedAtMs"].includes(k)) ||
      typeof refreshToken !== "string" || !refreshToken || Buffer.byteLength(refreshToken) > 8192 ||
      /[\x00-\x20\x7f]/.test(refreshToken) ||
      (scope !== undefined && (typeof scope !== "string" || Buffer.byteLength(scope) > 4096 || /[\x00-\x1f\x7f]/.test(scope))) ||
      typeof connectedAtMs !== "number" || !Number.isSafeInteger(connectedAtMs) || connectedAtMs <= 0) {
    throw new CalendarGrantUnavailable();
  }
  return { refreshToken, ...(scope === undefined ? {} : { scope }), connectedAtMs };
}

/** Separate strict envelope for reviewed durable grants. Uses the existing
 * AES-GCM/SHA-256 key derivation pattern; authoritative identity and grant
 * version are authenticated as associated data. Never accept plaintext/v1. */
export class EncryptedCalendarGrantCodec {
  private readonly key: Buffer;
  constructor(secret: string, private readonly officeNamespace: string) {
    if (typeof secret !== "string" || Buffer.byteLength(secret) < 32 || Buffer.byteLength(secret) > 1024 ||
        secret.trim() !== secret || !/^[A-Za-z0-9._:-]{1,128}$/.test(officeNamespace)) {
      throw new CalendarGrantUnavailable();
    }
    this.key = createHash("sha256").update(secret).digest();
  }
  private aad(binding: CalendarGrantBinding): Buffer {
    return Buffer.from(JSON.stringify(["pixeloffice-calendar-grant-v2", this.officeNamespace,
      binding.subject, binding.revision, binding.version]), "utf8");
  }
  encode(binding: CalendarGrantBinding, record: CalendarGrantSecret): string {
    try {
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key, iv);
      cipher.setAAD(this.aad(binding));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(safeRecord(record)), "utf8"), cipher.final()]);
      const encoded = "v2:" + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
      if (encoded.length > 32768) throw new CalendarGrantUnavailable();
      return encoded;
    } catch { throw new CalendarGrantUnavailable(); }
  }
  decode(binding: CalendarGrantBinding, raw: unknown): CalendarGrantSecret {
    try {
      if (typeof raw !== "string" || raw.length > 32768 || !raw.startsWith("v2:")) throw Error();
      const packed = Buffer.from(raw.slice(3), "base64");
      if (packed.length <= 28 || packed.toString("base64") !== raw.slice(3)) throw Error();
      const decipher = createDecipheriv("aes-256-gcm", this.key, packed.subarray(0, 12));
      decipher.setAAD(this.aad(binding));
      decipher.setAuthTag(packed.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]);
      return safeRecord(JSON.parse(plain.toString("utf8")));
    } catch { throw new CalendarGrantUnavailable(); }
  }
}
