// Small helper for encrypting Deriv API tokens before they're stored in
// Supabase. A Deriv API token is equivalent to a password for whichever
// account it was issued for (real-money or demo) — it must never be
// stored in plaintext, logged, or sent back to the browser after the
// initial OAuth capture.
//
// Uses AES-256-GCM with a random IV per encryption call. The key comes
// from DERIV_TOKEN_ENCRYPTION_KEY (a 32-byte value, hex-encoded — generate
// one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
// and set it in your environment; it must never be committed to source
// control, and if it's ever lost every stored token becomes unrecoverable
// and every user has to reconnect their Deriv account).

import crypto from 'crypto';

const KEY_HEX = process.env.DERIV_TOKEN_ENCRYPTION_KEY || null;
export const encryptionConfigured = Boolean(KEY_HEX && KEY_HEX.length === 64);

if (KEY_HEX && !encryptionConfigured) {
  console.warn('[crypto] DERIV_TOKEN_ENCRYPTION_KEY is set but is not a 64-character hex string (32 bytes) — ignoring it.');
}
if (!encryptionConfigured) {
  console.warn('[crypto] DERIV_TOKEN_ENCRYPTION_KEY is not configured — Deriv account linking will be disabled until it is set.');
}

const KEY = encryptionConfigured ? Buffer.from(KEY_HEX, 'hex') : null;

export function encryptToken(plaintext) {
  if (!KEY) throw new Error('Token encryption is not configured on the server.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Store iv + tag + ciphertext together, base64, as a single column value.
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

export function decryptToken(stored) {
  if (!KEY) throw new Error('Token encryption is not configured on the server.');
  const buf = Buffer.from(stored, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const encrypted = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}
