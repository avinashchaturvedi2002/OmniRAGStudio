import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const PREFIX = "enc:v1:";

let warnedMissingKey = false;

function getEncryptionKey(): Buffer {
  const raw = process.env.BYOK_ENCRYPTION_KEY?.trim();
  const isProd =
    (process.env.environmentType || "").trim().toLowerCase() === "prod";

  if (!raw) {
    if (isProd) {
      throw new Error(
        "BYOK_ENCRYPTION_KEY must be set when environmentType=prod"
      );
    }
    if (!warnedMissingKey) {
      warnedMissingKey = true;
      console.warn(
        "Warning: BYOK_ENCRYPTION_KEY is not set; using development-only fallback key."
      );
    }
    return crypto
      .createHash("sha256")
      .update("dev-only-byok-encryption-key-change-me")
      .digest();
  }

  return crypto.createHash("sha256").update(raw).digest();
}

/**
 * Encrypt a plaintext secret using AES-256-GCM.
 */
export function encryptSecret(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`;
}

/**
 * Decrypt an AES-256-GCM secret produced by `encryptSecret`.
 */
export function decryptSecret(ciphertext: string): string {
  if (!ciphertext.startsWith(PREFIX)) {
    return ciphertext;
  }

  const payload = ciphertext.slice(PREFIX.length);
  const parts = payload.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted secret format");
  }

  const [ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error("Invalid encrypted secret components");
  }

  const key = getEncryptionKey();
  const iv = Buffer.from(ivB64, "base64");
  const authTag = Buffer.from(tagB64, "base64");
  const encrypted = Buffer.from(dataB64, "base64");

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);

  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
    "utf8"
  );
}
