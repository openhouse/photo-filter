// Read the existing album census, then query one Photos database session.
// No image bytes, network connection or album rewrite are required.
import path from "node:path";
import { constants, createReadStream } from "node:fs";
import { link, mkdtemp, open, readFile, rename } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getLocalRoot } from "../config/storage-paths.js";
import {
  extractPersons,
  resolvePhotoBasename,
  normalizeLookupFilename,
} from "../controllers/api/filename-controller.js";
import { buildExportedFilename } from "../utils/exported-filename.js";
import { listActivePeopleSources, scanSource } from "../services/people-index.js";
import { lock } from "../storage/native.js";
import {
  checkPrivate,
  digest,
  isDigest,
  isOverlay,
  isUUID,
  loadPeopleOverlay,
  requireSync,
  sourceBinding,
  syncDir,
} from "./people-sync-overlay.js";

function libraryRows(ids) {
  const script = fileURLToPath(new URL("./people_by_uuid.py", import.meta.url));
  const python = fileURLToPath(new URL("../venv/bin/python3", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = execFile(python, ["-B", script], { maxBuffer: 128 * 1024 * 1024 }, (err, out) => {
      if (err) return reject(new Error("PEOPLE_SYNC_LIBRARY_READ"));
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error("PEOPLE_SYNC_LIBRARY_FORMAT"));
      }
    });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify(ids));
  });
}

async function census(sources) {
  const assets = new Map(),
    owners = new Map(),
    manifest = [];
  for (const source of sources.filter((s) => !isOverlay(s))) {
    const seen = new Set();
    const sourceSha256 = await scanSource(source, createReadStream, (photo) => {
      const { uuid, original_filename: original } = photo;
      const key = resolvePhotoBasename(photo)?.key;
      requireSync(isUUID(uuid) && original && typeof original === "string" && key, "IDENTITY");
      requireSync(!seen.has(uuid), "DUPLICATE");
      seen.add(uuid);
      for (const k of [key, normalizeLookupFilename(buildExportedFilename(photo)).lookupKey]) {
        if (!k) continue;
        requireSync(!owners.has(k) || owners.get(k) === uuid, "AMBIGUOUS");
        owners.set(k, uuid);
      }
      const entry = assets.get(uuid) ?? { original, observations: [] };
      requireSync(entry.original === original, "IDENTITY");
      entry.observations.push(extractPersons(photo).sort());
      assets.set(uuid, entry);
    });
    manifest.push({ ...source, sourceSha256 });
  }
  requireSync(assets.size > 0, "NO_ASSETS");
  return { assets, sourcesSha256: sourceBinding(manifest) };
}

async function plan(readLibrary) {
  const sources = await listActivePeopleSources();
  const previous = await loadPeopleOverlay(sources.find(isOverlay));
  const { assets, sourcesSha256 } = await census(sources);
  const sourceChanged = Boolean(previous && previous.body.sourcesSha256 !== sourcesSha256);
  const ids = Array.from(assets.keys()).sort();
  const { librarySha256, rows } = await readLibrary(ids);
  requireSync(
    isDigest(librarySha256) && (!previous || previous.body.librarySha256 === librarySha256),
    "LIBRARY",
  );
  requireSync(Array.isArray(rows) && rows.length === ids.length, "INCOMPLETE");
  const changes = [];
  let changedAssets = 0,
    changedRows = 0,
    retractions = 0;
  for (const [i, row] of rows.entries()) {
    const id = ids[i],
      asset = assets.get(id);
    requireSync(
      Array.isArray(row) &&
        row.length === 3 &&
        row[0] === id &&
        row[1] === asset.original &&
        Array.isArray(row[2]) &&
        row[2].every((n) => typeof n === "string" && n.trim()),
      "IDENTITY",
    );
    const names = [...new Set(row[2])].sort();
    const differs = (labels) =>
      labels.length !== names.length || names.some((n, k) => n !== labels[k]);
    if (asset.observations.some(differs)) changes.push([id, names]);
    const current = sourceChanged ? undefined : previous?.overrides.get(id);
    const count = asset.observations.filter((old) => differs(current ?? old)).length;
    if (count) {
      ++changedAssets;
      changedRows += count;
      if (!names.length) ++retractions;
    }
  }
  const edition = {
    version: 1,
    previousSha256: previous?.sourceSha256 ?? null,
    librarySha256,
    sourcesSha256,
    changes,
  };
  return {
    edition,
    summary: {
      assets: ids.length,
      changedAssets,
      changedRows,
      retractions,
      sourceChanged,
      planSha256: digest(JSON.stringify(edition)),
      published: false,
    },
  };
}

async function syncDirectory(dir) {
  const h = await open(dir, "r");
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}

async function publish(root, edition) {
  const destination = syncDir(root);
  // A first edition becomes visible with a single directory rename.
  const dir = edition.previousSha256 ? destination : await mkdtemp(destination + ".stage-");
  await checkPrivate(dir, true);
  const file = path.join(dir, "current.json");
  if (edition.previousSha256) {
    const prior = path.join(dir, edition.previousSha256 + ".json");
    try {
      await link(file, prior);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    await checkPrivate(prior);
    requireSync(digest(await readFile(prior)) === edition.previousSha256, "HISTORY");
    await syncDirectory(dir);
  }
  const body = { ...edition, observedAt: new Date().toISOString() };
  const tmp = path.join(dir, randomUUID() + ".tmp");
  const h = await open(tmp, "wx", 0o600);
  try {
    await h.writeFile(JSON.stringify({ ...body, checksum: digest(JSON.stringify(body)) }));
    await h.sync();
  } finally {
    await h.close();
  }
  await loadPeopleOverlay({ absolutePath: tmp });
  await rename(tmp, file);
  await syncDirectory(dir);
  if (!edition.previousSha256) {
    const marker = await open(path.join(root, ".people-sync-required"), "wx", 0o600);
    try { await marker.sync(); } finally { await marker.close(); }
    // Require the overlay before the first directory becomes visible.
    // An interrupted activation must hold instead of reverting to raw names.
    await syncDirectory(root);
    await rename(dir, destination);
    await syncDirectory(root);
  }
}

export async function syncPeople({ readLibrary = libraryRows, apply } = {}) {
  if (apply === undefined) return (await plan(readLibrary)).summary;
  requireSync(isDigest(apply), "INVALID_PLAN");
  const root = getLocalRoot();
  const lockPath = path.join(root, ".people-sync.lock");
  const h = await open(
    lockPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    await checkPrivate(lockPath);
    await lock(h);
    const { summary, edition } = await plan(readLibrary);
    requireSync(summary.planSha256 === apply, "STALE_PLAN");
    if (!summary.changedAssets && !summary.sourceChanged) return summary;
    // External exports do not take the overlay lock. Recheck the complete source
    // binding before publication. The bulk reader also checks it on every build.
    const now = await listActivePeopleSources();
    const manifest = [];
    for (const source of now.filter((s) => !isOverlay(s))) {
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(source.absolutePath)) hash.update(bytes);
      const sourceSha256 = hash.digest("hex");
      manifest.push({ ...source, sourceSha256 });
    }
    requireSync(sourceBinding(manifest) === edition.sourcesSha256, "STALE_PLAN");
    await publish(root, edition);
    return { ...summary, published: true };
  } finally {
    await h.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    requireSync(!args.length || (args.length === 2 && args[0] === "--apply"), "USAGE");
    console.log(JSON.stringify(await syncPeople({ apply: args[1] })));
  } catch (e) {
    const code = /^PEOPLE_SYNC_[A-Z_]+$/.test(e?.message) ? e.message : "PEOPLE_SYNC_FAILED";
    console.error(JSON.stringify({ code }));
    process.exitCode = 1;
  }
}
