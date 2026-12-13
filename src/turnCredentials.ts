import type { TurnCredentialIssuance } from "./ledger.ts";

export interface TurnIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}
const encode = (value: Uint8Array) => btoa(String.fromCharCode(...value));
const decode = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
export async function credentialKey(value: string | undefined): Promise<CryptoKey> {
  if (!value) throw new Error("Missing TURN credential key");
  const bytes = /^[0-9a-fA-F]{64}$/.test(value)
    ? Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16))
    : decode(value);
  if (bytes.length !== 32) throw new Error("Invalid TURN credential key");
  return await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
function aad(issuance: TurnCredentialIssuance) {
  return new TextEncoder().encode(JSON.stringify([
    issuance.accountId, issuance.customIdentifier, issuance.turnSessionId, issuance.expiresAt,
  ]));
}
export async function encryptCredentials(key: CryptoKey, issuance: TurnCredentialIssuance, servers: TurnIceServer[]) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(issuance) },
    key, new TextEncoder().encode(JSON.stringify(servers)));
  return { iv: encode(iv), ciphertext: encode(new Uint8Array(ciphertext)) };
}
export async function decryptCredentials(key: CryptoKey, issuance: TurnCredentialIssuance): Promise<TurnIceServer[]> {
  const encrypted = issuance.encryptedCredentials!;
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(encrypted.iv), additionalData: aad(issuance) },
    key, decode(encrypted.ciphertext));
  return JSON.parse(new TextDecoder().decode(plaintext));
}
export function remainingCredentialTtl(issuance: TurnCredentialIssuance, now = Date.now()) {
  return Math.max(0, Math.floor((Date.parse(issuance.expiresAt) - now) / 1000));
}
