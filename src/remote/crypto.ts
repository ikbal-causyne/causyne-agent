/**
 * Causyne Agent — Zero-Knowledge Remote Cryptography (Node 24 Native)
 *
 * Implements:
 *   1. Noise_IK_25519_ChaChaPoly_SHA256 authenticated end-to-end encrypted tunnel
 *      between a paired mobile client (Initiator) and Causyne Host (Responder).
 *   2. AES-256-GCM E2EE push notification box sealing/opening compatible with
 *      Android javax.crypto AES/GCM/NoPadding and stateless FCM push relays.
 *   3. Human-verifiable SHA-256 key fingerprints and 6-digit SAS codes.
 *
 * Uses strictly Node.js 24 built-in `node:crypto` with zero external packages.
 */

import crypto from 'node:crypto';

export const REMOTE_PROTOCOL_NAME = 'Noise_IK_25519_ChaChaPoly_SHA256';
export const REMOTE_PROLOGUE = Buffer.from('causyne-remote-v1', 'utf8');
export const PUSH_BOX_AAD = Buffer.from('causyne-push-v1', 'utf8');

export const FRAME_KEEPALIVE = 0x00;
export const FRAME_HANDSHAKE_INIT = 0x01;
export const FRAME_HANDSHAKE_RESP = 0x02;
export const FRAME_TRANSPORT_DATA = 0x03;

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

const KEY_LEN = 32;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const MAX_PUSH_BOX_BYTES = 2700;
const MAX_TRANSPORT_COUNTER = 0xFFFF_FFFF; // Force rekey well before 2^64

export interface X25519KeyPair {
  readonly publicKey: Buffer;
  readonly privateKey: Buffer;
}

export interface SerializedX25519KeyPair {
  readonly publicKeyBase64: string;
  readonly privateKeyBase64: string;
}

export function generateX25519KeyPair(): X25519KeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  const rawPub = Buffer.from(spki.subarray(spki.length - KEY_LEN));
  const rawPriv = Buffer.from(pkcs8.subarray(pkcs8.length - KEY_LEN));
  return { publicKey: rawPub, privateKey: rawPriv };
}

export function serializeKeyPair(kp: X25519KeyPair): SerializedX25519KeyPair {
  return {
    publicKeyBase64: kp.publicKey.toString('base64'),
    privateKeyBase64: kp.privateKey.toString('base64')
  };
}

export function deserializeKeyPair(raw: SerializedX25519KeyPair): X25519KeyPair {
  const publicKey = Buffer.from(raw.publicKeyBase64, 'base64');
  const privateKey = Buffer.from(raw.privateKeyBase64, 'base64');
  if (publicKey.length !== KEY_LEN || privateKey.length !== KEY_LEN) {
    throw new Error('Invalid X25519 key pair length');
  }
  return { publicKey, privateKey };
}

export function x25519Dh(privateKeyRaw: Buffer, publicKeyRaw: Buffer): Buffer {
  if (privateKeyRaw.length !== KEY_LEN || publicKeyRaw.length !== KEY_LEN) {
    throw new Error('X25519 DH requires 32-byte raw keys');
  }
  const privObj = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, privateKeyRaw]),
    format: 'der',
    type: 'pkcs8'
  });
  const pubObj = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, publicKeyRaw]),
    format: 'der',
    type: 'spki'
  });
  const shared = crypto.diffieHellman({ privateKey: privObj, publicKey: pubObj });
  if (shared.every((byte) => byte === 0)) {
    throw new Error('X25519 shared secret is all-zero (low-order public key rejected)');
  }
  return shared;
}

export function sha256(...parts: readonly Buffer[]): Buffer {
  const hash = crypto.createHash('sha256');
  for (const part of parts) {
    hash.update(part);
  }
  return hash.digest();
}

export function hmacSha256(key: Buffer, ...parts: readonly Buffer[]): Buffer {
  const mac = crypto.createHmac('sha256', key);
  for (const part of parts) {
    mac.update(part);
  }
  return mac.digest();
}

/**
 * Standard Noise HKDF with 2 outputs (32 bytes each):
 *   tempKey = HMAC-SHA256(chainingKey, ikm)
 *   out1    = HMAC-SHA256(tempKey, 0x01)
 *   out2    = HMAC-SHA256(tempKey, out1 || 0x02)
 */
export function noiseHkdf2(chainingKey: Buffer, ikm: Buffer): readonly [Buffer, Buffer] {
  const tempKey = hmacSha256(chainingKey, ikm);
  const out1 = hmacSha256(tempKey, Buffer.from([0x01]));
  const out2 = hmacSha256(tempKey, out1, Buffer.from([0x02]));
  return [out1, out2] as const;
}

function encodeNoiseNonce(counter: number): Buffer {
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > MAX_TRANSPORT_COUNTER) {
    throw new Error('Noise nonce counter out of safe range; rekey required');
  }
  const nonce = Buffer.alloc(NONCE_LEN);
  nonce.writeUInt32LE(counter >>> 0, 4);
  nonce.writeUInt32LE(Math.floor(counter / 0x1_0000_0000) >>> 0, 8);
  return nonce;
}

export function chacha20Poly1305Encrypt(key: Buffer, counter: number, aad: Buffer, plaintext: Buffer): Buffer {
  if (key.length !== KEY_LEN) throw new Error('ChaCha20-Poly1305 requires a 32-byte key');
  const nonce = encodeNoiseNonce(counter);
  const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG_LEN });
  if (aad.length > 0) cipher.setAAD(aad, { plaintextLength: plaintext.length });
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ciphertext, tag]);
}

export function chacha20Poly1305Decrypt(key: Buffer, counter: number, aad: Buffer, ciphertextAndTag: Buffer): Buffer {
  if (key.length !== KEY_LEN) throw new Error('ChaCha20-Poly1305 requires a 32-byte key');
  if (ciphertextAndTag.length < TAG_LEN) throw new Error('Ciphertext frame truncated');
  const nonce = encodeNoiseNonce(counter);
  const ciphertext = ciphertextAndTag.subarray(0, ciphertextAndTag.length - TAG_LEN);
  const tag = ciphertextAndTag.subarray(ciphertextAndTag.length - TAG_LEN);
  const decipher = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG_LEN });
  if (aad.length > 0) decipher.setAAD(aad, { plaintextLength: ciphertext.length });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function initialNoiseState(responderStaticPublicKey: Buffer): { ck: Buffer; h: Buffer } {
  if (responderStaticPublicKey.length !== KEY_LEN) {
    throw new Error('Responder static public key must be 32 bytes');
  }
  const nameBuf = Buffer.from(REMOTE_PROTOCOL_NAME, 'utf8');
  const h0 = nameBuf.length <= KEY_LEN
    ? Buffer.concat([nameBuf, Buffer.alloc(KEY_LEN - nameBuf.length)])
    : sha256(nameBuf);
  const ck = Buffer.from(h0);
  const h1 = sha256(h0, REMOTE_PROLOGUE);
  const h2 = sha256(h1, responderStaticPublicKey);
  return { ck, h: h2 };
}

export class NoiseTransportCipher {
  private readonly sendKey: Buffer;
  private readonly recvKey: Buffer;
  private sendCounter = 0;
  private recvCounter = 0;
  readonly handshakeHash: Buffer;

  constructor(sendKey: Buffer, recvKey: Buffer, handshakeHash: Buffer) {
    this.sendKey = Buffer.from(sendKey);
    this.recvKey = Buffer.from(recvKey);
    this.handshakeHash = Buffer.from(handshakeHash);
  }

  get framesSent(): number {
    return this.sendCounter;
  }

  get framesReceived(): number {
    return this.recvCounter;
  }

  encryptFrame(plaintext: Buffer | string): Buffer {
    const plainBuf = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext;
    const counter = this.sendCounter++;
    const sealed = chacha20Poly1305Encrypt(this.sendKey, counter, Buffer.alloc(0), plainBuf);
    const header = Buffer.alloc(1 + 8);
    header[0] = FRAME_TRANSPORT_DATA;
    header.writeUInt32LE(counter >>> 0, 1);
    header.writeUInt32LE(Math.floor(counter / 0x1_0000_0000) >>> 0, 5);
    return Buffer.concat([header, sealed]);
  }

  decryptFrame(frame: Buffer): Buffer {
    if (frame.length < 1 + 8 + TAG_LEN || frame[0] !== FRAME_TRANSPORT_DATA) {
      throw new Error('Invalid Noise transport frame');
    }
    const low = frame.readUInt32LE(1);
    const high = frame.readUInt32LE(5);
    const counter = high * 0x1_0000_0000 + low;
    if (counter !== this.recvCounter) {
      throw new Error(`Out-of-order or replayed Noise frame (expected ${this.recvCounter}, got ${counter})`);
    }
    const plaintext = chacha20Poly1305Decrypt(this.recvKey, counter, Buffer.alloc(0), frame.subarray(9));
    this.recvCounter++;
    return plaintext;
  }
}

export interface NoiseInitiatorHandshakeState {
  readonly frame1: Buffer;
  finish(frame2: Buffer): { payload: Buffer; transport: NoiseTransportCipher };
}

/**
 * Mobile / Client side (Initiator) of Noise_IK_25519_ChaChaPoly_SHA256.
 * Knows responderStaticPublicKey in advance (pinned via QR pairing).
 */
export function startNoiseIKInitiator(
  initiatorStatic: X25519KeyPair,
  responderStaticPublicKey: Buffer,
  payload1: Buffer = Buffer.alloc(0)
): NoiseInitiatorHandshakeState {
  let { ck, h } = initialNoiseState(responderStaticPublicKey);
  const ephemeral = generateX25519KeyPair();

  // -> e
  h = sha256(h, ephemeral.publicKey);

  // -> es
  const es = x25519Dh(ephemeral.privateKey, responderStaticPublicKey);
  let k: Buffer;
  [ck, k] = noiseHkdf2(ck, es);

  // -> s (encrypted with k)
  const encStatic = chacha20Poly1305Encrypt(k, 0, h, initiatorStatic.publicKey);
  h = sha256(h, encStatic);

  // -> ss
  const ss = x25519Dh(initiatorStatic.privateKey, responderStaticPublicKey);
  [ck, k] = noiseHkdf2(ck, ss);

  // -> payload1
  const encPayload1 = chacha20Poly1305Encrypt(k, 0, h, payload1);
  h = sha256(h, encPayload1);

  const frame1 = Buffer.concat([
    Buffer.from([FRAME_HANDSHAKE_INIT]),
    ephemeral.publicKey,
    encStatic,
    encPayload1
  ]);

  let completed = false;

  return {
    frame1,
    finish(frame2: Buffer): { payload: Buffer; transport: NoiseTransportCipher } {
      if (completed) throw new Error('Noise_IK initiator handshake already completed');
      if (frame2.length < 1 + KEY_LEN + TAG_LEN || frame2[0] !== FRAME_HANDSHAKE_RESP) {
        throw new Error('Malformed Noise_IK response frame');
      }
      const rePub = frame2.subarray(1, 1 + KEY_LEN);
      const encPayload2 = frame2.subarray(1 + KEY_LEN);

      // <- e
      let hNext = sha256(h, rePub);

      // <- ee
      const ee = x25519Dh(ephemeral.privateKey, rePub);
      let [ckNext, kNext] = noiseHkdf2(ck, ee);

      // <- se
      const se = x25519Dh(initiatorStatic.privateKey, rePub);
      [ckNext, kNext] = noiseHkdf2(ckNext, se);

      // <- payload2
      const payload2 = chacha20Poly1305Decrypt(kNext, 0, hNext, encPayload2);
      hNext = sha256(hNext, encPayload2);

      const [kI2R, kR2I] = noiseHkdf2(ckNext, Buffer.alloc(0));
      completed = true;
      return {
        payload: payload2,
        transport: new NoiseTransportCipher(kI2R, kR2I, hNext)
      };
    }
  };
}

export interface NoiseResponderHandshakeResult {
  readonly initiatorStaticPublicKey: Buffer;
  readonly payload1: Buffer;
  accept(payload2?: Buffer): { frame2: Buffer; transport: NoiseTransportCipher };
}

/**
 * Causyne Host side (Responder) of Noise_IK_25519_ChaChaPoly_SHA256.
 * Decrypts and authenticates the initiator's static public key + payload1,
 * letting the caller verify authorization BEFORE calling `accept(payload2)`.
 */
export function processNoiseIKResponder(
  responderStatic: X25519KeyPair,
  frame1: Buffer
): NoiseResponderHandshakeResult {
  const minLen = 1 + KEY_LEN + (KEY_LEN + TAG_LEN) + TAG_LEN;
  if (frame1.length < minLen || frame1[0] !== FRAME_HANDSHAKE_INIT) {
    throw new Error('Malformed Noise_IK initiator frame');
  }
  let { ck, h } = initialNoiseState(responderStatic.publicKey);
  const iePub = frame1.subarray(1, 1 + KEY_LEN);
  const encStatic = frame1.subarray(1 + KEY_LEN, 1 + KEY_LEN + KEY_LEN + TAG_LEN);
  const encPayload1 = frame1.subarray(1 + KEY_LEN + KEY_LEN + TAG_LEN);

  // -> e
  h = sha256(h, iePub);

  // -> es
  const es = x25519Dh(responderStatic.privateKey, iePub);
  let k: Buffer;
  [ck, k] = noiseHkdf2(ck, es);

  // -> s
  const initiatorStaticPublicKey = chacha20Poly1305Decrypt(k, 0, h, encStatic);
  if (initiatorStaticPublicKey.length !== KEY_LEN) {
    throw new Error('Invalid initiator static public key length');
  }
  h = sha256(h, encStatic);

  // -> ss
  const ss = x25519Dh(responderStatic.privateKey, initiatorStaticPublicKey);
  [ck, k] = noiseHkdf2(ck, ss);

  // -> payload1
  const payload1 = chacha20Poly1305Decrypt(k, 0, h, encPayload1);
  h = sha256(h, encPayload1);

  let accepted = false;

  return {
    initiatorStaticPublicKey,
    payload1,
    accept(payload2: Buffer = Buffer.alloc(0)): { frame2: Buffer; transport: NoiseTransportCipher } {
      if (accepted) throw new Error('Noise_IK responder handshake already accepted');
      const re = generateX25519KeyPair();

      // <- e
      let hNext = sha256(h, re.publicKey);

      // <- ee
      const ee = x25519Dh(re.privateKey, iePub);
      let [ckNext, kNext] = noiseHkdf2(ck, ee);

      // <- se
      const se = x25519Dh(re.privateKey, initiatorStaticPublicKey);
      [ckNext, kNext] = noiseHkdf2(ckNext, se);

      // <- payload2
      const encPayload2 = chacha20Poly1305Encrypt(kNext, 0, hNext, payload2);
      hNext = sha256(hNext, encPayload2);

      const frame2 = Buffer.concat([
        Buffer.from([FRAME_HANDSHAKE_RESP]),
        re.publicKey,
        encPayload2
      ]);

      const [kI2R, kR2I] = noiseHkdf2(ckNext, Buffer.alloc(0));
      accepted = true;
      return {
        frame2,
        transport: new NoiseTransportCipher(kR2I, kI2R, hNext)
      };
    }
  };
}

/**
 * Seal a push notification JSON payload using AES-256-GCM:
 *   box = base64(12-byte IV || ciphertext || 16-byte tag)
 * AAD = "causyne-push-v1"
 * Matches Android javax.crypto AES/GCM/NoPadding byte-for-byte.
 */
export function sealPushBox(pushKey32: Buffer, payload: Record<string, unknown>): string {
  if (pushKey32.length !== KEY_LEN) {
    throw new Error('Push encryption key must be 32 bytes');
  }
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  if (plaintext.length + NONCE_LEN + TAG_LEN > MAX_PUSH_BOX_BYTES) {
    throw new Error(`Push payload exceeds maximum box limit (${MAX_PUSH_BOX_BYTES} bytes)`);
  }
  const iv = crypto.randomBytes(NONCE_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', pushKey32, iv);
  cipher.setAAD(PUSH_BOX_AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ciphertext, tag]).toString('base64');
}

export function openPushBox(pushKey32: Buffer, boxBase64: string): Record<string, unknown> {
  if (pushKey32.length !== KEY_LEN) {
    throw new Error('Push decryption key must be 32 bytes');
  }
  const raw = Buffer.from(boxBase64, 'base64');
  if (raw.length <= NONCE_LEN + TAG_LEN || raw.length > MAX_PUSH_BOX_BYTES) {
    throw new Error('Invalid push box size');
  }
  const iv = raw.subarray(0, NONCE_LEN);
  const ciphertext = raw.subarray(NONCE_LEN, raw.length - TAG_LEN);
  const tag = raw.subarray(raw.length - TAG_LEN);
  const decipher = crypto.createDecipheriv('aes-256-gcm', pushKey32, iv);
  decipher.setAAD(PUSH_BOX_AAD);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const parsed: unknown = JSON.parse(plaintext.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Decrypted push box must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Format a human-verifiable key fingerprint (6 groups of 4 uppercase hex chars).
 */
export function computeKeyFingerprint(publicKey: Buffer): string {
  const digest = sha256(Buffer.from('causyne-fp-v1', 'utf8'), publicKey);
  const hex = digest.subarray(0, 12).toString('hex').toUpperCase();
  const groups: string[] = [];
  for (let i = 0; i < hex.length; i += 4) {
    groups.push(hex.slice(i, i + 4));
  }
  return groups.join('-');
}

/**
 * Derive a 6-digit Short Authentication String (SAS) code bound to the host
 * public key and single-use pairing token so the user can visually confirm
 * out-of-band pairing authenticity.
 */
export function computePairingSasCode(hostPublicKey: Buffer, pairingToken: string): string {
  const digest = sha256(
    Buffer.from('causyne-sas-v1', 'utf8'),
    hostPublicKey,
    Buffer.from(pairingToken, 'utf8')
  );
  const num = digest.readUInt32BE(0) % 1_000_000;
  return String(num).padStart(6, '0');
}

export function constantTimeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
