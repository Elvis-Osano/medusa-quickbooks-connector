import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto"

import { TOKEN_CIPHER_PREFIX } from "../types"

const deriveKey = (encryptionKey: string) =>
  createHash("sha256").update(encryptionKey).digest()

export const isEncryptedToken = (value: string | null | undefined) =>
  !!value && value.startsWith(TOKEN_CIPHER_PREFIX)

export const encryptToken = (
  plaintext: string | null | undefined,
  encryptionKey: string,
): string | null => {
  if (!plaintext) {
    return null
  }

  if (isEncryptedToken(plaintext)) {
    return plaintext
  }

  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", deriveKey(encryptionKey), iv)
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ])
  const tag = cipher.getAuthTag()

  return `${TOKEN_CIPHER_PREFIX}${Buffer.concat([iv, tag, encrypted]).toString("base64url")}`
}

export const decryptToken = (
  value: string | null | undefined,
  encryptionKey: string,
): string | null => {
  if (!value) {
    return null
  }

  if (!isEncryptedToken(value)) {
    return value
  }

  const raw = Buffer.from(value.slice(TOKEN_CIPHER_PREFIX.length), "base64url")
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(12, 28)
  const encrypted = raw.subarray(28)
  const decipher = createDecipheriv("aes-256-gcm", deriveKey(encryptionKey), iv)
  decipher.setAuthTag(tag)

  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
    "utf8",
  )
}
