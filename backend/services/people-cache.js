// The cache is disposable. The ordered export bytes remain authoritative.
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { deserialize, serialize } from "node:v8";
import { lock } from "../storage/native.js";

const FORMAT = "photo-filter-people-cache-v2";
const RESOLVER = "filename-validated-labels-v3:" + process.versions.icu + ":" + Intl.Collator().resolvedOptions().locale;
const GENERATION = /^index-[a-f0-9-]{36}\.bin$/;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function validatePrivate(info, directory = false) {
  if (
    !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1) ||
    (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077))
  ) {
    throw Object.assign(new Error("Unsafe people cache permissions"), {
      code: "PEOPLE_INDEX_PERMISSIONS",
    });
  }
}

async function withFile(filename, flags, fn) {
  const handle = await open(filename, flags | constants.O_NOFOLLOW, 0o600);
  try {
    validatePrivate(await handle.stat());
    return await fn(handle);
  } finally {
    await handle.close();
  }
}

async function writeNew(filename, bytes) {
  await withFile(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, async (handle) => {
    await handle.writeFile(bytes);
    await handle.sync();
  });
}

async function readPrivate(filename) {
  return withFile(filename, constants.O_RDONLY | constants.O_NONBLOCK, (handle) => handle.readFile());
}

async function syncDirectory(dir) {
  const fd = await open(dir, "r");
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

function header(file, bytes, snapshot, sha256) {
  return {
    format: FORMAT,
    resolver: RESOLVER,
    schemaVersion: snapshot.schemaVersion,
    file,
    size: bytes.length,
    sha256,
    corpusSha256: snapshot.corpusSha256,
    sourceCount: snapshot.sourceCount,
    entryCount: snapshot.entryCount,
    generatedAt: snapshot.generatedAt,
  };
}

async function readGeneration(dir, schemaVersion, resident) {
  try {
    const manifest = (await readPrivate(path.join(dir, "current.json"))).toString();
    const { file, format, resolver, schemaVersion: schema, size, sha256 } = JSON.parse(manifest);
    if (
      schema !== schemaVersion ||
      format !== FORMAT ||
      resolver !== RESOLVER ||
      typeof file !== "string" ||
      !GENERATION.test(file)
    )
      return;
    const bytes = await readPrivate(path.join(dir, file));
    if (bytes.length !== size || digest(bytes) !== sha256) return;
    // Avoid allocating a second full set of maps during a timed verification.
    // The payload, manifest and every active source still have to match.
    if (resident && JSON.stringify(header(file, bytes, resident, sha256)) === manifest) {
      return resident;
    }
    const snapshot = deserialize(bytes);
    if (JSON.stringify(header(file, bytes, snapshot, sha256)) === manifest) return snapshot;
  } catch (err) {
    if (err.code === "PEOPLE_INDEX_PERMISSIONS") throw err;
    // Missing, interrupted, corrupt or no longer supported. Parse from source.
  }
}

async function fileHash(filename) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest("hex");
}

async function matches(snapshot, sources) {
  if (sources.length !== snapshot.sources.length) return false;
  for (const [i, source] of sources.entries()) {
    const stored = snapshot.sources[i];
    if (
      stored.relativePath !== source.relativePath ||
      stored.albumUUID !== source.albumUUID ||
      stored.sourceSha256 !== (await fileHash(source.absolutePath))
    )
      return false;
  }
  return true;
}

async function census(listSources) {
  const ordered = (await listSources())
    .map((source) => ({
      ...source,
      relativePath: source.relativePath.split(path.sep).join("/").normalize("NFC"),
    }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  if (!ordered.length) {
    throw Object.assign(new Error("No active photos.json sources were found"), {
      statusCode: 503,
      code: "PEOPLE_INDEX_NO_SOURCES",
    });
  }
  const stamps = [];
  for (const { absolutePath, relativePath, albumUUID } of ordered) {
    const s = await stat(absolutePath, { bigint: true });
    if (!s.isFile()) throw new Error("Expected a regular metadata source");
    stamps.push([absolutePath, relativePath, albumUUID, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs]);
  }
  return { ordered, stamp: JSON.stringify(stamps, (_, v) => (typeof v === "bigint" ? String(v) : v)) };
}

async function stage(dir, snapshot) {
  const id = randomUUID();
  const file = "index-" + id + ".bin";
  const pointer = path.join(dir, id + ".tmp");
  const bytes = serialize(snapshot);
  const sha256 = digest(bytes);
  const manifest = JSON.stringify(header(file, bytes, snapshot, sha256));
  const dest = path.join(dir, file);
  await writeNew(dest, bytes);
  if ((await fileHash(dest)) !== sha256) throw new Error("Incomplete people cache write");
  await writeNew(pointer, manifest);
  if ((await readPrivate(pointer)).toString() !== manifest)
    throw new Error("Incomplete people manifest");
  await syncDirectory(dir);
  return async () => {
    await rename(pointer, path.join(dir, "current.json"));
    await syncDirectory(dir);
    // Readers hold their own immutable in-memory copy. Only this lock holder
    // reads files from disk. Clear superseded or abandoned generations.
    for (const name of await readdir(dir).catch(() => [])) {
      if (name !== file && (GENERATION.test(name) || /^[a-f0-9-]{36}\.tmp$/.test(name))) {
        await unlink(path.join(dir, name)).catch(() => {});
      }
    }
  };
}

export async function verifyPeopleGeneration({ dir, listSources, buildSnapshot, schemaVersion, force, resident }) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  validatePrivate(await lstat(dir), true);
  return withFile(
    path.join(dir, "writer.lock"),
    constants.O_RDWR | constants.O_CREAT,
    async (handle) => {
      const waiting = performance.now();
      await lock(handle);
      const lockWaitMs = Math.round((performance.now() - waiting) * 100) / 100;
      let disk = !force && (await readGeneration(dir, schemaVersion, resident));
      for (let attempt = 0; attempt < 3; attempt++) {
        const { ordered, stamp } = await census(listSources);
        const reused = Boolean(disk && (await matches(disk, ordered)));
        // Release stale records before parsing a potentially large replacement.
        if (!reused) disk = null;
        const snapshot = reused ? disk : await buildSnapshot(ordered);
        const publish = reused ? null : await stage(dir, snapshot);
        if (stamp !== (await census(listSources)).stamp) continue;
        if (publish) await publish();
        return { snapshot, reused, lockWaitMs };
      }
      throw Object.assign(new Error("Metadata changed during index verification"), {
        code: "PEOPLE_INDEX_CHANGING",
        statusCode: 503,
      });
    },
  );
}
