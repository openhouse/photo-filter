import { getAlbumMetadataRoot } from '../../config/storage-paths.js';
import path from "path";
import fs from "fs-extra";
import { fileURLToPath } from "url";
import pLimit from "p-limit";
import {
  getAlbumImagesDir,
  getExportBase,
  ensureRoots,
  getLibraryRoot,
} from "../../config/storage-paths.js";
import { buildExportedFilename } from "../../utils/exported-filename.js";
import { ensureAlbumPrepared } from "../../utils/prepare-album.js";
import {albumSources} from "../../utils/materialize-album-image.js";
import {exportCounts, exportOptions, countAttempt, exportResponse, copyAlbumSelection, albumImage} from "../../utils/export-copies.js";
import { getCloneConcurrency } from "../../config/concurrency.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function exportAll(req, res) {
  try {
    const albumUUID = req.params.albumUUID;
    const { persons = [] } = req.body || {};

    await ensureRoots();
    const dataDir = getAlbumMetadataRoot();
    const albumDir = path.join(dataDir, "albums", albumUUID);
    const photosJSON = path.join(albumDir, "photos.json");
    const imagesDir = getAlbumImagesDir(albumUUID);
    const legacyImagesDir = path.join(albumDir, "images");
    const exportBase = getExportBase(albumUUID);
    const libraryRoot = getLibraryRoot();

    console.log("exportAll paths:", { imagesDir, exportBase });

    const venvDir = path.join(__dirname, "..", "..", "venv");
    const python = path.join(venvDir, "bin", "python3");
    const pyExport = path.join(
      __dirname,
      "..",
      "..",
      "scripts",
      "export_photos_in_album.py",
    );
    const osxphotos = path.join(venvDir, "bin", "osxphotos");

    const options = exportOptions(req.body);
    if (!(await fs.pathExists(photosJSON))) {
      await ensureAlbumPrepared({
        ...options,
        albumUUID,
        albumDir,
        photosJSON,
        imagesDir,
        legacyImagesDir,
        exportBase,
        libraryRoot,
        python,
        pyExport,
        osxphotos,
      });
    }

    const photos = await fs.readJson(photosJSON);
    photos.forEach((photo) => {
      photo.exportedFilename = buildExportedFilename(photo);
    });

    let filtered = photos;
    if (persons.length > 0) {
      filtered = photos.filter((photo) => {
        const names = Array.isArray(photo.persons) ? photo.persons : [];
        return persons.every((name) => names.includes(name));
      });
    }

    await fs.ensureDir(exportBase);
    const albumAllDir = path.join(exportBase, "_all");
    await fs.ensureDir(albumAllDir);

    const limit = pLimit(getCloneConcurrency());
    const stats = exportCounts();
    const sources = await albumSources(filtered);
    const context = {albumUUID, imagesDir, sources, ...options};
    await Promise.all(filtered.map(photo => limit(() => countAttempt(stats, async () => {
      const source = await albumImage(context, photo);
      return copyAlbumSelection(source, path.join(albumAllDir, photo.exportedFilename), 'export-all/' + albumUUID, options);
    }, photo.exportedFilename))));
    return exportResponse(res, stats, albumAllDir);
  } catch (err) {
    console.error("exportAll error:", err);
    return res
      .status(500)
      .json({ errors: [{ detail: "Internal Server Error" }] });
  }
}
