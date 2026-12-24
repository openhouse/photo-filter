// Private, optional metadata overlay. A verified generation replaces all older
// spellings for the UUID in every active album, including a confirmed empty list.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const isOverlay = (source) => source.relativePath === "people-sync.json";
export const isUUID = (v) =>
  typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
export const isDigest = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const syncDir = (root) => path.join(root, ".people-sync");
export function requireSync(condition, reason = "CORRUPT") {
  if (!condition) {
    const code = "PEOPLE_SYNC_" + reason;
    throw Object.assign(new Error(code), { code, statusCode: 503 });
  }
}

export function sourceBinding(sources) {
  return digest(
    JSON.stringify(
      sources
        .map((s) => [s.relativePath.normalize("NFC"), s.albumUUID, s.sourceSha256])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  );
}

export async function checkPrivate(file, directory = false) {
  const info = await lstat(file);
  requireSync(
    (directory ? info.isDirectory() : info.isFile()) &&
      (info.mode & 0o077) === 0 &&
      (!process.getuid || process.getuid() === info.uid),
    "PERMISSIONS",
  );
}

export async function appendPeopleOverlay(sources, root) {
  try {
    await checkPrivate(syncDir(root), true);
  } catch (err) {
    if (err.code === "ENOENT") {
      // A previously activated source must never revert to the raw labels
      // just because a corrections directory is missing after a restore.
      const marker = await lstat(path.join(root, ".people-sync-required")).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      requireSync(!marker, "MISSING");
      return sources;
    }
    throw err;
  }
  const absolutePath = path.join(syncDir(root), "current.json");
  await checkPrivate(absolutePath).catch(error => {
    requireSync(error.code !== "ENOENT", "MISSING");
    throw error;
  });
  return [
    ...sources,
    { absolutePath, albumUUID: "@people-sync", relativePath: "people-sync.json" },
  ];
}

export async function loadPeopleOverlay(source, openSource = createReadStream) {
  if (!source) return null;
  const bytes = await buffer(openSource(source.absolutePath));
  let parsed;
  try {
    parsed = JSON.parse(bytes);
  } catch {
    requireSync(false);
  }
  const { checksum, ...body } = parsed ?? {};
  requireSync(
    body.version === 1 &&
      checksum === digest(JSON.stringify(body)) &&
      isDigest(body.librarySha256) &&
      isDigest(body.sourcesSha256) &&
      (body.previousSha256 === null || isDigest(body.previousSha256)) &&
      Array.isArray(body.changes),
  );
  const overrides = new Map();
  for (const pair of body.changes) {
    requireSync(Array.isArray(pair) && pair.length === 2);
    const [id, names] = pair;
    requireSync(
      isUUID(id) &&
        !overrides.has(id) &&
        Array.isArray(names) &&
        names.every((n) => typeof n === "string" && n.trim()),
    );
    overrides.set(id, names);
  }
  return { body, overrides, sourceSha256: digest(bytes) };
}
