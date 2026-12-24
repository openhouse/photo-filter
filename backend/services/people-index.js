import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { verifyPeopleGeneration } from "./people-cache.js";
import { fileURLToPath } from "node:url";
import fs from "fs-extra";
import StreamArray from "stream-json/streamers/StreamArray.js";
import {
  appendPeopleOverlay,
  isOverlay,
  isUUID,
  loadPeopleOverlay,
  requireSync,
  sourceBinding,
} from "../scripts/people-sync-overlay.js";
import { getLocalRoot } from "../config/storage-paths.js";
import { buildExportedFilename } from "../utils/exported-filename.js";
import {
  createOriginalLookup,
  extractPersons,
  getOriginalFilenameCandidate,
  normalizeLookupFilename,
  normalizeOriginalName,
  resolvePhotoBasename,
} from "../utils/people-filename.js";

export const PEOPLE_INDEX_SCHEMA_VERSION = 1;
const CORPUS_SALT = "photo-filter-people-index-v1\0";

function indexError(code, message, statusCode = 500) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function normalizeRelativePath(value) {
  return String(value).split(path.sep).join("/").normalize("NFC");
}

// The legacy reader tolerates missing fields and unnamed faces. Validate
// actual labels before extractPersons can drop or stringify bad data.
function validLabel(value) {
  return value == null || (typeof value === "string" && value.trim().length > 0);
}

function validPhotoRecord(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  for (const names of [row.persons, row.persons_full, row.face_names]) {
    if (names !== undefined && (!Array.isArray(names) || !names.every(validLabel))) return false;
  }
  return row.faceInfo === undefined || (
    Array.isArray(row.faceInfo) && row.faceInfo.every((face) =>
      face === null || (typeof face === "object" && !Array.isArray(face) && validLabel(face.name)),
    )
  );
}

export async function scanSource(source, openSource, onPhoto) {
  const hash = crypto.createHash("sha256");
  const tap = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  const sink = new Writable({
    objectMode: true,
    write({ value }, _encoding, done) {
      try {
        if (!validPhotoRecord(value)) {
          throw indexError(
            "PEOPLE_INDEX_INVALID_SOURCE",
            "Invalid photo metadata record",
          );
        }
        onPhoto(value, source);
      } catch (error) {
        return done(error);
      }
      done();
    },
  });
  try {
    await pipeline(openSource(source.absolutePath), tap, StreamArray.withParser(), sink);
  } catch (error) {
    // stream-json reports structural and syntax errors without an error code.
    // Transport and storage failures retain their own retry semantics.
    if (!error.code && /^(Parser |Top-level object should be an array)/.test(error.message)) {
      throw indexError("PEOPLE_INDEX_INVALID_SOURCE", "Invalid photo metadata JSON");
    }
    throw error;
  }
  return hash.digest("hex");
}

export async function buildPeopleSnapshot(
  sources,
  { openSource = createReadStream } = {},
) {
  const ordered = [...sources]
    .map((source) => ({
      ...source,
      relativePath: normalizeRelativePath(source.relativePath),
    }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  if (!ordered.some((source) => !isOverlay(source))) {
    throw indexError(
      "PEOPLE_INDEX_NO_SOURCES",
      "No active photos.json sources were found",
      503,
    );
  }
  const exact = new Map();
  const aliases = new Map();
  const records = new Map();
  const owners = new Map();
  const conflicts = new Set();
  const manifest = [];
  let entryCount = 0;

  const overlay = await loadPeopleOverlay(ordered.find(isOverlay), openSource);
  for (const source of ordered) {
    if (isOverlay(source)) {
      manifest.push({
        relativePath: source.relativePath,
        sourceSha256: overlay.sourceSha256,
        albumUUID: source.albumUUID,
      });
      continue;
    }
    const sourceSha256 = await scanSource(source, openSource, (photo) => {
      const exported = resolvePhotoBasename(photo);
      if (!exported) return;
      const generated = normalizeLookupFilename(buildExportedFilename(photo));
      const semantic = generated.error
        ? exported
        : {
            filename: generated.filename,
            key: generated.lookupKey,
          };
      // Legacy rows may lack an asset ID. Only conflicting known owners
      // disprove the previous assumption of repeated album membership.
      if (isUUID(photo.uuid)) {
        const id = photo.uuid.toLowerCase();
        for (const key of [exported.key, semantic.key]) {
          if (owners.has(key) && owners.get(key) !== id) conflicts.add(key);
          else owners.set(key, id);
        }
      }
      let record = records.get(semantic.key);
      if (!record) {
        record = {
          resolvedFilename: exported.filename,
          people: new Set(),
          albumUUIDs: new Set(),
        };
        records.set(semantic.key, record);
      }
      const names = overlay?.overrides.get(photo.uuid) ?? extractPersons(photo);
      for (const person of names) record.people.add(person);
      record.albumUUIDs.add(source.albumUUID);
      if (!exact.has(exported.key)) exact.set(exported.key, record);
      if (!exact.has(semantic.key)) exact.set(semantic.key, record);

      const original = normalizeOriginalName(
        getOriginalFilenameCandidate(photo),
      );
      if (original) {
        const candidates = aliases.get(original.key) ?? new Map();
        candidates.set(semantic.key, record);
        aliases.set(original.key, candidates);
      }
      entryCount += 1;
    });
    manifest.push({
      relativePath: source.relativePath,
      sourceSha256,
      albumUUID: source.albumUUID,
    });
  }

  if (overlay)
    requireSync(
      overlay.body.sourcesSha256 ===
        sourceBinding(manifest.filter((source) => !isOverlay(source))),
      "STALE",
    );
  const corpus = crypto.createHash("sha256");
  corpus.update(CORPUS_SALT);
  // Preserve existing v1 pins for unambiguous exports only. An older
  // unguarded union must never satisfy a pin for a held record.
  if (conflicts.size) corpus.update("conflicting-asset-ids-v1\0");
  for (const key of conflicts) {
    exact.get(key).ambiguous = true;
    if (records.has(key)) records.get(key).ambiguous = true;
  }
  for (const source of manifest) {
    corpus.update(source.relativePath);
    corpus.update("\0");
    corpus.update(source.sourceSha256);
    corpus.update("\0");
  }

  const frozenRecords = new Map(
    [...records.values()].map((record) => [
      record,
      Object.freeze({
        ambiguous: !!record.ambiguous,
        resolvedFilename: record.ambiguous ? null : record.resolvedFilename,
        people: Object.freeze(
          record.ambiguous
            ? []
            : [...record.people].sort((a, b) => a.localeCompare(b)),
        ),
        albumUUIDs: Object.freeze([...record.albumUUIDs]),
      }),
    ]),
  );
  for (const [key, record] of exact) {
    exact.set(key, frozenRecords.get(record));
  }
  for (const [key, candidates] of aliases) {
    aliases.set(
      key,
      new Map(
        [...candidates.keys()].map((identityKey) => [
          identityKey,
          frozenRecords.get(candidates.get(identityKey)),
        ]),
      ),
    );
  }

  return Object.freeze({
    schemaVersion: PEOPLE_INDEX_SCHEMA_VERSION,
    corpusSha256: corpus.digest("hex"),
    generatedAt: new Date().toISOString(),
    sourceCount: manifest.length,
    entryCount,
    sources: Object.freeze(manifest),
    exact,
    aliases,
  });
}

function result(filename, status, record = null) {
  if (record?.ambiguous) status = "ambiguous";
  return {
    filename,
    resolvedFilename: record?.resolvedFilename ?? null,
    people: record ? [...record.people] : [],
    status,
  };
}

export function lookupPeopleInSnapshot(snapshot, rawFilename) {
  const normalized = normalizeLookupFilename(rawFilename);
  const requested =
    typeof rawFilename === "string" ? rawFilename : String(rawFilename ?? "");
  if (normalized.error) return result(requested, "invalid");

  const exact = snapshot.exact.get(normalized.lookupKey);
  if (exact) return result(normalized.filename, "exact", exact);

  const original = createOriginalLookup(normalized.filename);
  if (!original) return result(normalized.filename, "missing");
  if (snapshot.aliases.resolve) {
    return snapshot.aliases.resolve(normalized.filename, original.key);
  }
  return aliasResult(normalized.filename, snapshot.aliases.get(original.key));
}

function aliasResult(filename, candidates) {
  if (!candidates?.size) return result(filename, "missing");
  if (candidates.size > 1) return result(filename, "ambiguous");
  return result(filename, "alias", candidates.values().next().value);
}

export async function listActivePeopleSources() {
  const localRoot = getLocalRoot();
  const albumsDir = path.join(localRoot, "albums");
  const backendRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const backendData = process.env.PF_PEOPLE_METADATA_ROOT
    ? path.resolve(process.env.PF_PEOPLE_METADATA_ROOT)
    : path.join(backendRoot, "data");
  const entries = (
    await fs.readdir(albumsDir, { withFileTypes: true }).catch((error) => {
      if (error?.code === "ENOENT") return [];
      throw error;
    })
  )
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));
  const sources = [];
  const seen = new Set();

  for (const entry of entries) {
    const candidates = [
      [
        path.join(albumsDir, entry.name, "images", "photos.json"),
        `albums/${entry.name}/images/photos.json`,
      ],
      [
        path.join(albumsDir, entry.name, "photos.json"),
        `albums/${entry.name}/photos.json`,
      ],
      [
        path.join(backendData, "albums", entry.name, "photos.json"),
        `backend-data/albums/${entry.name}/photos.json`,
      ],
      [path.join(backendData, "photos.json"), "backend-data/photos.json"],
    ];
    for (const [absolutePath, relativePath] of candidates) {
      try {
        await fs.stat(absolutePath);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      const key = path.resolve(absolutePath);
      if (!seen.has(key)) {
        seen.add(key);
        sources.push({
          albumUUID: entry.name,
          absolutePath,
          relativePath,
        });
      }
      break;
    }
  }
  return appendPeopleOverlay(sources, localRoot);
}

// Object.freeze alone cannot protect a Map. Expose lookups only, including
// on the deserialized copy whose original frozen attributes were not saved.
function readOnlySnapshot(value) {
  const { exact, aliases } = value;
  function freezeRow(row) {
    if (Object.isFrozen(row)) return;
    Object.freeze(row.people);
    Object.freeze(row.albumUUIDs);
    Object.freeze(row);
  }
  for (const row of exact.values()) freezeRow(row);
  for (const group of aliases.values()) {
    for (const row of group.values()) freezeRow(row);
  }
  return Object.freeze({
    ...value,
    sources: Object.freeze(value.sources.map((row) => Object.freeze(row))),
    exact: Object.freeze({ get: (key) => exact.get(key) }),
    aliases: Object.freeze({
      get: (key) => {
        const candidates = aliases.get(key);
        return candidates && new Map(candidates);
      },
      // Keep get() defensive for map readers. Lookups never copy a
      // potentially large group of repeated camera filenames.
      resolve: (filename, key) => aliasResult(filename, aliases.get(key)),
    }),
  });
}

export function createPeopleIndexService({
  now = () => performance.now(),
  listSources = listActivePeopleSources,
  buildSnapshot = buildPeopleSnapshot,
  cacheDir = listSources === listActivePeopleSources &&
  process.env.PF_PEOPLE_DISK_CACHE !== "0"
    ? path.join(getLocalRoot(), ".people-index-v1")
    : null,
} = {}) {
  // Explicit refresh publishes the bulk page pin. Automatic GET verification
  // can advance the filename view without invalidating an active page sequence.
  let snapshot = null;
  let latest = null;
  let filenameDeadline = 0;
  let filenameError = null;
  let filenameVerifiedAt = null;
  let lastRefreshError = null;
  let lockWaitMs = null;
  let lastVerification = null;
  let verifiedAt = null;
  let tail = null;

  async function verify(job) {
    const { mode } = job;
    try {
      const force = mode === "force";
      const result = cacheDir
        ? await verifyPeopleGeneration({
            dir: cacheDir,
            resident: latest,
            listSources,
            buildSnapshot,
            schemaVersion: PEOPLE_INDEX_SCHEMA_VERSION,
            force,
          })
        : { snapshot: await buildSnapshot(await listSources()), reused: false };
      const unchanged =
        !force && snapshot?.corpusSha256 === result.snapshot.corpusSha256;
      const reuse =
        !force && latest?.corpusSha256 === result.snapshot.corpusSha256;
      if (!reuse) {
        latest = unchanged ? snapshot : readOnlySnapshot(result.snapshot);
      }
      filenameVerifiedAt = new Date().toISOString();
      filenameDeadline = now() + 60_000;
      filenameError = null;
      lastRefreshError = null;
      if (job.publish) {
        snapshot = latest;
        lockWaitMs = result.lockWaitMs ?? null;
        lastVerification = result.reused ? "disk" : "parsed";
        verifiedAt = filenameVerifiedAt;
      }
      return {
        snapshot: latest,
        indexStatus: force
          ? "forced"
          : unchanged || result.reused
            ? "verified"
            : "rebuilt",
      };
    } catch (error) {
      // A damaged export must not trigger a new full scan per waiting GET.
      // Explicit POST verification always bypasses the short error cooldown.
      filenameDeadline = now() + 1_000;
      filenameError = error;
      lastRefreshError = {
        at: new Date().toISOString(),
        code: error.code || "PEOPLE_INDEX_ERROR",
      };
      throw error;
    } finally {
      if (tail === job) tail = null;
    }
  }

  async function enqueue(mode, publish) {
    if (mode !== "verify" && mode !== "force") {
      throw indexError("INVALID_REFRESH_MODE", "Invalid refresh mode", 400);
    }
    // A force can satisfy a verify, never the reverse. A failed predecessor
    // must not prevent the next queued verification.
    if (tail && (tail.mode === mode || tail.mode === "force")) {
      if (publish) tail.publish = true;
      return tail.promise;
    }
    const previous = tail?.promise;
    const job = { mode, publish };
    tail = job;
    job.promise = Promise.resolve(previous)
      .catch(() => {})
      .then(() => verify(job));
    return job.promise;
  }

  function refresh({ mode = "verify" } = {}) {
    return enqueue(mode, true);
  }

  async function lookupFilename(filename) {
    let view = latest;
    if (tail || now() >= filenameDeadline) {
      view = (await enqueue("verify", false)).snapshot;
    } else if (filenameError) {
      throw filenameError;
    }
    return {
      ...lookupPeopleInSnapshot(view, filename),
      corpusSha256: view.corpusSha256,
    };
  }

  async function selectSnapshot({
    refresh: mode = "verify",
    expectedCorpusSha256,
  } = {}) {
    let selected;
    if (mode === "snapshot") {
      if (!snapshot) {
        throw indexError(
          "PEOPLE_INDEX_UNAVAILABLE",
          "No verified people-index snapshot is loaded",
          409,
        );
      }
      selected = { snapshot, indexStatus: "snapshot" };
    } else if (mode === "verify" || mode === "force") {
      selected = await refresh({ mode });
    } else {
      throw indexError("INVALID_REFRESH_MODE", "Invalid refresh mode", 400);
    }
    if (
      expectedCorpusSha256 &&
      expectedCorpusSha256 !== selected.snapshot.corpusSha256
    ) {
      throw indexError(
        "PEOPLE_CORPUS_MISMATCH",
        "The requested people-index corpus is not loaded",
        409,
      );
    }
    return selected;
  }

  return {
    refresh,
    lookupFilename,
    async resolve(filenames, options = {}) {
      const selected = await selectSnapshot(options);
      return {
        data: filenames.map((filename) =>
          lookupPeopleInSnapshot(selected.snapshot, filename),
        ),
        meta: {
          schemaVersion: selected.snapshot.schemaVersion,
          corpusSha256: selected.snapshot.corpusSha256,
          sourceCount: selected.snapshot.sourceCount,
          entryCount: selected.snapshot.entryCount,
          indexStatus: selected.indexStatus,
          sourceFreshness: "unknown",
        },
      };
    },
    status() {
      return {
        schemaVersion: PEOPLE_INDEX_SCHEMA_VERSION,
        loaded: Boolean(snapshot),
        filenameVerifiedAt,
        filenameCorpusSha256: latest?.corpusSha256 ?? null,
        corpusSha256: snapshot?.corpusSha256 ?? null,
        generatedAt: snapshot?.generatedAt ?? null,
        sourceCount: snapshot?.sourceCount ?? 0,
        entryCount: snapshot?.entryCount ?? 0,
        storage: cacheDir ? "disk" : "memory",
        refreshing: Boolean(tail),
        lockWaitMs,
        verifiedAt,
        lastVerification,
        sourceFreshness: "unknown",
        lastRefreshError,
      };
    },
  };
}
