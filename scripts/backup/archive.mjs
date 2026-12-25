/**
 * One encrypted backup file: gzip inside AES-256-GCM, key from the passphrase with scrypt. node:crypto only.
 *
 *   magic "OMSBK1\n" | salt 16 | iv 12 | ciphertext | tag 16
 *
 * Inside: entries of  u32 header length | header JSON {name} | chunks (u32 length | bytes) | u32 0
 * and a last entry `manifest.json` with the size and SHA-256 of every other entry. An archive without it is cut off.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGunzip, createGzip } from "node:zlib";

const MAGIC = Buffer.from("OMSBK1\n");
const HEAD = MAGIC.length + 16 + 12;
const TAG = 16;
const MAX_CHUNK = 1 << 20;
export const MANIFEST = "manifest.json";

const deriveKey = (passphrase, salt) => promisify(scrypt)(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

/**
 * `entries`: async iterable of { name, content: async iterable of Buffers }. Nothing is written to disk unencrypted.
 * Returns the manifest.
 */
export async function writeArchive(path, passphrase, entries, info) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await deriveKey(passphrase, salt), iv);
  const manifest = { ...info, entries: [] };

  async function* frames() {
    for await (const { name, content } of entries) {
      const header = Buffer.from(JSON.stringify({ name }));
      yield Buffer.concat([u32(header.length), header]);
      const hash = createHash("sha256");
      let size = 0;
      for await (const raw of content) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        for (let at = 0; at < chunk.length; at += MAX_CHUNK) {
          const part = chunk.subarray(at, at + MAX_CHUNK);
          hash.update(part);
          size += part.length;
          yield u32(part.length);
          yield part;
        }
      }
      yield u32(0);
      manifest.entries.push({ name, size, sha256: hash.digest("hex") });
    }
    const header = Buffer.from(JSON.stringify({ name: MANIFEST }));
    const body = Buffer.from(JSON.stringify(manifest));
    yield Buffer.concat([u32(header.length), header]);
    for (let at = 0; at < body.length; at += MAX_CHUNK) {
      const part = body.subarray(at, at + MAX_CHUNK);
      yield u32(part.length);
      yield part;
    }
    yield u32(0);
  }

  async function* file(source) {
    yield Buffer.concat([MAGIC, salt, iv]);
    yield* source;
    yield cipher.getAuthTag();
  }
  await pipeline(Readable.from(frames(), { objectMode: false }), createGzip(), cipher, file, createWriteStream(path, { flags: "wx", mode: 0o600 }));
  return manifest;
}

async function readHead(path) {
  const { size } = await stat(path);
  if (size < HEAD + TAG) throw new Error("not a backup file (too short)");
  const fh = await open(path, "r");
  try {
    const head = Buffer.alloc(HEAD);
    const tag = Buffer.alloc(TAG);
    await fh.read(head, 0, HEAD, 0);
    await fh.read(tag, 0, TAG, size - TAG);
    if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not a backup file");
    return { salt: head.subarray(MAGIC.length, MAGIC.length + 16), iv: head.subarray(MAGIC.length + 16), tag, size };
  } finally {
    await fh.close();
  }
}

/**
 * Reads every entry in order: `onEntry(name)` returns a function that receives its chunks, or nothing to skip it.
 * Contents count only once this resolves: the GCM tag and the manifest are checked at the very end.
 */
export async function readArchive(path, passphrase, onEntry = () => undefined) {
  const { salt, iv, tag, size } = await readHead(path);
  const decipher = createDecipheriv("aes-256-gcm", await deriveKey(passphrase, salt), iv);
  decipher.setAuthTag(tag);

  let buffered = Buffer.alloc(0);
  let entry = null;
  let manifestBody = null;
  const seen = [];

  async function consume(chunk) {
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
    for (;;) {
      if (buffered.length < 4) return;
      const length = buffered.readUInt32BE(0);
      if (length > MAX_CHUNK) throw new Error("backup file is damaged");
      if (buffered.length < 4 + length) return;
      const body = buffered.subarray(4, 4 + length);
      buffered = buffered.subarray(4 + length);
      if (!entry) {
        const { name } = JSON.parse(body.toString("utf8"));
        const sink = name === MANIFEST ? (b) => void (manifestBody = Buffer.concat([manifestBody ?? Buffer.alloc(0), b])) : await onEntry(name);
        entry = { name, sink, hash: createHash("sha256"), size: 0 };
      } else if (length === 0) {
        if (entry.name !== MANIFEST) seen.push({ name: entry.name, size: entry.size, sha256: entry.hash.digest("hex") });
        entry = null;
      } else {
        entry.hash.update(body);
        entry.size += body.length;
        await entry.sink?.(Buffer.from(body));
      }
    }
  }

  try {
    await pipeline(
      createReadStream(path, { start: HEAD, end: size - TAG - 1 }),
      decipher,
      createGunzip(),
      new Transform({ transform: (chunk, _enc, done) => void consume(chunk).then(() => done(), done) }).resume()
    );
  } catch (err) {
    if (/authenticate|incorrect header|unexpected end|invalid/i.test(err.message)) {
      throw new Error("wrong passphrase, or the backup file is damaged", { cause: err });
    }
    throw err;
  }
  if (entry || buffered.length || !manifestBody) throw new Error("backup file is incomplete");
  const manifest = JSON.parse(manifestBody.toString("utf8"));
  if (JSON.stringify(manifest.entries) !== JSON.stringify(seen)) throw new Error("backup contents do not match their manifest");
  return manifest;
}
