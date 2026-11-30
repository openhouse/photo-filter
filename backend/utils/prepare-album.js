// backend/utils/prepare-album.js

import fs from "fs-extra";
import path from "path";
import pLimit from "p-limit";
import { runPythonScript } from "./run-python-script.js";
import {
  loadUuidsFromFile,
  runOsxphotosExportImages,
} from "./export-images.js";
import {
  loadStatus,
  writeStatus,
  clearStatus,
  recordHeartbeat,
} from "./export-status.js";
import { ensureLegacySymlink } from "./symlinks.js";
import {
  getLibraryRoot,
} from "../config/storage-paths.js";
import { buildExportedFilename } from "./exported-filename.js";
import {albumSources, ensureAlbumImageMaterialized} from "./materialize-album-image.js";
import {exportCounts, countAttempt} from "./export-copies.js";
import {randomUUID} from "node:crypto";
import { getCloneConcurrency } from "../config/concurrency.js";

const CLONE_CONCURRENCY = getCloneConcurrency();

const inFlight = new Map();

async function prepareAlbumInternal(context) {
  const {
    albumUUID,
    albumDir,
    photosJSON,
    imagesDir,
    legacyImagesDir,
    exportBase,
    libraryRoot = getLibraryRoot(),
    python,
    pyExport,
    osxphotos,
  } = context;

  const uuidsFile = path.join(imagesDir, "uuids.txt");

  await fs.ensureDir(albumDir);
  await fs.ensureDir(imagesDir);
  await fs.ensureDir(libraryRoot);
  await ensureLegacySymlink(imagesDir, legacyImagesDir, { logger: console });

  const status = await loadStatus(albumUUID, { exportBase, photosJSON });
  const hasPhotos = await fs.pathExists(photosJSON);

  if (hasPhotos && !context.refreshLibrary) {
    if (!context.refresh && !context.verifyImages && status.status === "ready" && status.materializationVersion === 1) return status;
    // A cached metadata file may survive a failed export. Reconcile the
    // canonical renditions before publishing a new ready status.
    try {
      const materialization = await syncAlbumImagesFromLibrary({...context, photos: await fs.readJson(photosJSON)});
      return await writeStatus(albumUUID, exportBase, {status:"ready", materializationVersion:1,
        materialization, finishedAt:new Date().toISOString(), errorMessage:null});
    } catch (error) {
      await writeStatus(albumUUID, exportBase, {status:"error", errorMessage:error.message, materialization:error.counts});
      throw error;
    }
  }

  const startedAt = new Date().toISOString();
  const runningStatus = await writeStatus(albumUUID, exportBase, {
    status: "running",
    startedAt,
    finishedAt: null,
    errorMessage: null,
    logPath: path.join(exportBase, "logs", `export-${albumUUID}.log`),
    lastHeartbeatAt: startedAt,
  });

  await fs.ensureDir(path.dirname(runningStatus.logPath));
  const logStream = fs.createWriteStream(runningStatus.logPath, { flags: "a" });
  const stopHeartbeat = startStatusHeartbeat(albumUUID, exportBase);

  const closeLogStream = async () => {
    if (!logStream || logStream.destroyed || logStream.writableEnded) {
      return;
    }
    await new Promise((resolve) => {
      logStream.end(() => resolve());
    });
  };

  const logMessage = (message) => {
    if (!logStream || logStream.destroyed || logStream.writableEnded) {
      return;
    }
    logStream.write(`[${new Date().toISOString()}] ${message}\n`);
  };

  try {
    logMessage(`Starting export for album ${albumUUID}`);

    try {
      await fs.remove(uuidsFile);
    } catch (err) {
      logMessage(
        `WARN: ${albumUUID} failed to remove uuids file ${uuidsFile}: ${err.message}`,
      );
      console.warn(`[prepare-album] ${albumUUID} remove uuids failed`, {
        path: uuidsFile,
        code: err?.code,
        errno: err?.errno,
        message: err?.message,
      });
    }

    const { logPath } = await runPythonScript(
      python,
      pyExport,
      [albumUUID, uuidsFile],
      photosJSON,
      {
        albumUUID,
        exportBase,
        logPath: runningStatus.logPath,
        logStream,
        appendLog: true,
      },
    );
    const progressTimestamp = new Date().toISOString();
    await recordHeartbeat(albumUUID, exportBase, {
      lastProgressAt: progressTimestamp,
      lastHeartbeatAt: progressTimestamp,
    });
    const photos = await fs.readJson(photosJSON);
    const uuids = await loadUuidsFromFile(uuidsFile);
    let exportResult = null;

    if (uuids.length === 0 || photos.length === 0) {
      const message = `Album ${albumUUID} empty; skipping osxphotos export`;
      logMessage(message);
      console.log(`[prepare-album] ${message}`);
      await fs.ensureFile(path.join(imagesDir, ".skipped-empty"));
      const skippedTimestamp = new Date().toISOString();
      await recordHeartbeat(albumUUID, exportBase, {
        lastProgressAt: skippedTimestamp,
        lastHeartbeatAt: skippedTimestamp,
      });
      try {
        await fs.remove(path.join(libraryRoot, ".skipped-empty"));
      } catch (err) {
        logMessage(
          `WARN: ${albumUUID} failed to clear library empty marker: ${err.message}`,
        );
        console.warn(`[prepare-album] ${albumUUID} clear library marker failed`, {
          code: err?.code,
          errno: err?.errno,
          message: err?.message,
        });
      }
    } else {
      try {
        await fs.remove(path.join(imagesDir, ".skipped-empty"));
      } catch (err) {
        logMessage(
          `WARN: ${albumUUID} failed to clear skipped marker: ${err.message}`,
        );
        console.warn(`[prepare-album] ${albumUUID} clear skipped marker failed`, {
          code: err?.code,
          errno: err?.errno,
          message: err?.message,
        });
      }
      logMessage(`Starting library export for album ${albumUUID}`);
      exportResult = await runOsxphotosExportImages(
        osxphotos,
        albumUUID,
        libraryRoot,
        uuidsFile,
        {
          logStream,
        },
      );
      if (exportResult?.skippedReason === "empty-album") {
        logMessage(`Album ${albumUUID} empty; skipping osxphotos export`);
        await fs.ensureFile(path.join(imagesDir, ".skipped-empty"));
        const emptyTimestamp = new Date().toISOString();
        await recordHeartbeat(albumUUID, exportBase, {
          lastProgressAt: emptyTimestamp,
          lastHeartbeatAt: emptyTimestamp,
        });
      } else {
        logMessage(`Finished library export for album ${albumUUID}`);
        const materialization = await syncAlbumImagesFromLibrary({
          albumUUID,
          photos,
          imagesDir,
          libraryRoot,
          refresh: context.refresh,
          policy: context.policy,
          logger: {
            info: (message, extra) =>
              logMessage(`${message} ${formatExtra(extra)}`),
            warn: (message, extra) =>
              logMessage(`WARN: ${message} ${formatExtra(extra)}`),
          },
        });
        if (materialization) {
          logMessage(
            `[prepare-album] ${albumUUID} materialization ${formatExtra(materialization)}`,
          );
          const materializedAt = new Date().toISOString();
          await recordHeartbeat(albumUUID, exportBase, {
            materialization,
            lastMaterializedAt: materializedAt,
            lastProgressAt: materializedAt,
            lastHeartbeatAt: materializedAt,
          });
        }
      }
    }
    const completionTime = new Date().toISOString();
    const isEmptyExport =
      uuids.length === 0 ||
      photos.length === 0 ||
      exportResult?.skippedReason === "empty-album";
    const finalStatus = isEmptyExport ? "skipped-empty" : "ready";
    return await writeStatus(albumUUID, exportBase, {
      status: finalStatus,
      materializationVersion: 1,
      finishedAt: completionTime,
      errorMessage: null,
      logPath: logPath || runningStatus.logPath,
      exportedCount: exportResult?.exported ?? 0,
      lastProgressAt: completionTime,
      lastHeartbeatAt: completionTime,
    });
  } catch (err) {
    logMessage(`Export failed for album ${albumUUID}: ${err.message}`);
    const failureTime = new Date().toISOString();
    await writeStatus(albumUUID, exportBase, {
      status: "error",
      finishedAt: failureTime,
      errorMessage: err.message,
      materialization: err.counts,
      logPath: runningStatus.logPath,
      lastProgressAt: failureTime,
      lastHeartbeatAt: failureTime,
    });
    await closeLogStream().catch((err) => {
      console.warn(`[prepare-album] ${albumUUID} failed to close log stream`, {
        message: err?.message,
      });
    });
    throw err;
  }
  finally {
    await closeLogStream().catch((err) => {
      console.warn(`[prepare-album] ${albumUUID} failed to close log stream`, {
        message: err?.message,
      });
    });
    await stopHeartbeat().catch((err) => {
      console.warn(`[prepare-album] ${albumUUID} failed to stop heartbeat`, {
        message: err?.message,
      });
    });
  }
}

export function ensureAlbumPrepared(context) {
  const { albumUUID } = context;
  const key = JSON.stringify([!!context.refreshLibrary, !!context.refresh, !!context.verifyImages, context.policy || null]);
  const active = inFlight.get(albumUUID);
  if (active) return active.key === key ? active.promise : active.promise.catch(() => {}).then(() => ensureAlbumPrepared(context));
  const promise = prepareAlbumInternal(context)
    .catch((err) => {
      // On failure, clear cache so next attempt can retry fresh
      clearStatus(albumUUID);
      throw err;
    })
    .finally(() => {
      inFlight.delete(albumUUID);
    });
  inFlight.set(albumUUID, {key, promise});
  return promise;
}

function formatExtra(extra) {
  if (!extra) return "";
  try {
    return JSON.stringify(extra);
  } catch {
    return String(extra);
  }
}

function startStatusHeartbeat(albumUUID, exportBase, intervalMs = 15000) {
  let stopped = false;
  let running = false;

  const tick = async () => {
    if (stopped || running) {
      return;
    }
    running = true;
    try {
      await recordHeartbeat(albumUUID, exportBase);
    } catch (err) {
      console.warn(`[prepare-album] ${albumUUID} heartbeat update failed`, {
        message: err?.message,
      });
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer?.unref?.();

  void tick();

  return async () => {
    stopped = true;
    clearInterval(timer);
    while (running) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
}

async function syncAlbumImagesFromLibrary({albumUUID, photos, imagesDir, refresh, policy, logger}) {
  const sources = await albumSources(photos);
  const counts = exportCounts();
  const limit = pLimit(CLONE_CONCURRENCY);
  const manifest = Object.create(null);
  await Promise.all([...sources].map(([exportedName, source]) => limit(async () => {
    if (source.entry) manifest[exportedName] = source.entry.relative;
    await countAttempt(counts, async () => {
      const album = await ensureAlbumImageMaterialized({albumUUID, exportedName, imagesDir, sources, refresh, policy, logger});
      return album?.receipt;
    }, exportedName);
  })));
  if (counts.errors || counts.missing) throw Object.assign(new Error('Album preparation incomplete: ' + JSON.stringify(counts)), {code:'EMATERIALIZE', counts});
  const tmp = path.join(imagesDir, '.manifest-' + randomUUID() + '.tmp');
  try {
    await fs.writeJson(tmp, manifest);
    await fs.rename(tmp, path.join(imagesDir, 'manifest.json'));
  } finally { await fs.remove(tmp); }
  return counts;
}
