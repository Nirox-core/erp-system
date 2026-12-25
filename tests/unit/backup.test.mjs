import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { readArchive, writeArchive } from "../../scripts/backup/archive.mjs";
import { abandonedPartials, archiveDate, archiveName, expiredArchives, trialName } from "../../scripts/backup/config.mjs";

const PASS = "correct horse battery staple";
let dir;
before(async () => (dir = await mkdtemp(join(tmpdir(), "oms-backup-test-"))));
after(() => rm(dir, { recursive: true, force: true }));

async function* list(files) {
  for (const [name, body] of Object.entries(files)) yield { name, content: [body] };
}

test("round trip: large, empty and oddly named entries come back byte for byte", async () => {
  const files = { "data.sql": randomBytes(3_500_000), "files/a/empty": Buffer.alloc(0), "files/a/ü \"x\".png": Buffer.from("SECRET-MARKER") };
  const path = join(dir, "a.omsbk");
  await writeArchive(path, PASS, list(files), { source: "test" });
  assert.equal((await readFile(path)).includes("SECRET-MARKER"), false, "nothing readable in the file");
  const got = {};
  const manifest = await readArchive(path, PASS, (name) => {
    got[name] = [];
    return (chunk) => void got[name].push(chunk);
  });
  assert.equal(manifest.source, "test");
  assert.deepEqual(Object.keys(got), Object.keys(files));
  for (const [name, body] of Object.entries(files)) assert.ok(Buffer.concat(got[name]).equals(body), name);
});

test("many files: a list of contents larger than one chunk", async () => {
  async function* many() {
    for (let i = 0; i < 9_000; i++) yield { name: `files/product-images/b0000000-0000-4000-8000-000000000001/${i}.png`, content: [Buffer.from("x")] };
  }
  const path = join(dir, "many.omsbk");
  const written = await writeArchive(path, PASS, many(), {});
  assert.ok(JSON.stringify(written).length > 1 << 20, "the case is really covered");
  assert.equal((await readArchive(path, PASS)).entries.length, 9_000);
});

test("a wrong passphrase, a changed byte and a cut file are refused", async () => {
  const path = join(dir, "b.omsbk");
  await writeArchive(path, PASS, list({ "data.sql": randomBytes(200_000) }), {});
  await assert.rejects(readArchive(path, `${PASS}!`), /wrong passphrase, or the backup file is damaged/);
  const bytes = await readFile(path);
  const changed = Buffer.from(bytes);
  changed[bytes.length >> 1] ^= 1;
  await writeFile(join(dir, "c.omsbk"), changed);
  await assert.rejects(readArchive(join(dir, "c.omsbk"), PASS));
  await writeFile(join(dir, "d.omsbk"), bytes.subarray(0, bytes.length - 5000));
  await assert.rejects(readArchive(join(dir, "d.omsbk"), PASS));
  await writeFile(join(dir, "e.omsbk"), "hello");
  await assert.rejects(readArchive(join(dir, "e.omsbk"), PASS), /not a backup file/);
});

test("a dump that fails half way leaves an error, not a backup", async () => {
  async function* broken() {
    yield { name: "data.sql", content: (async function* () { yield Buffer.from("COPY"); throw new Error("docker stopped"); })() };
  }
  await assert.rejects(writeArchive(join(dir, "f.omsbk"), PASS, broken(), {}), /docker stopped/);
});

test("old backups go, the newest seven stay, other files are never touched", () => {
  const now = Date.UTC(2026, 5, 30);
  const day = (n) => archiveName(new Date(now - n * 86_400_000));
  assert.equal(archiveDate(day(1)).getTime(), now - 86_400_000);
  const names = [...Array.from({ length: 12 }, (_, i) => day(i * 10)), "photo.jpg", "oms-backup-old.omsbk", "oms-backup-20200101-000000.omsbk.partial"];
  assert.deepEqual(expiredArchives(names, now, 30), [70, 80, 90, 100, 110].map(day));
  assert.deepEqual(expiredArchives(names.slice(0, 7), now, 7), []);
  const trials = Array.from({ length: 9 }, () => trialName(new Date(now)));
  assert.deepEqual(expiredArchives([...names.slice(0, 7), ...trials], now, 7), [], "local trials do not count as backups");
});

test("leftovers of a stopped run go after three hours", () => {
  const now = Date.UTC(2026, 5, 30, 12);
  const partial = (h) => `${archiveName(new Date(now - h * 3_600_000))}.partial`;
  assert.deepEqual(abandonedPartials([partial(1), partial(4), "photo.partial", archiveName(new Date(0))], now), [partial(4)]);
});
