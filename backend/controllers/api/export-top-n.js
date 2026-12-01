import {albumSources} from '../../utils/materialize-album-image.js';
import {exportCounts, exportOptions, countAttempt, exportResponse, copyAlbumSelection, albumImage} from '../../utils/export-copies.js';
import { getAlbumMetadataRoot } from '../../config/storage-paths.js';
import path from "path";
import fs from "fs-extra";
import { fileURLToPath } from "url";
import { getNestedProperty } from "../../utils/helpers.js";
import {
  getAlbumImagesDir,
  getExportBase,
  ensureRoots,
  getLibraryRoot,
} from "../../config/storage-paths.js";
import { ensureAlbumPrepared } from "../../utils/prepare-album.js";
import { buildExportedFilename } from "../../utils/exported-filename.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Aesthetic score attributes to process
export const AESTHETIC_ATTRIBUTES = [
  "overall",
  "curation",
  "highlight_visibility",
  "behavioral",
  "harmonious_color",
  "immersiveness",
  "interaction",
  "interesting_subject",
  "pleasant_camera_tilt",
  "pleasant_composition",
  "pleasant_lighting",
  "pleasant_pattern",
  "pleasant_perspective",
  "pleasant_post_processing",
  "pleasant_reflection",
  "pleasant_symmetry",
  "sharply_focused_subject",
  "tastefully_blurred",
  "well_chosen_subject",
  "well_framed_subject",
  "well_timed_shot",
];

export function topPhotosForScore(photos, attribute, count) {
  const scoreKey = `score.${attribute}`;
  return [...photos].sort((a, b) => {
    const va = getNestedProperty(a, scoreKey);
    const vb = getNestedProperty(b, scoreKey);
    if (va === undefined || va === null) return 1;
    if (vb === undefined || vb === null) return -1;
    return vb - va;
  }).slice(0, count);
}

export async function exportTopN(req, res) {
  try {
    const albumUUID = req.params.albumUUID;
    const { n, persons = [] } = req.body || {};
    const topN = Math.max(parseInt(n, 10) || 1, 1);

    await ensureRoots();
    const dataDir = getAlbumMetadataRoot();
    const albumDir = path.join(dataDir, "albums", albumUUID);
    const photosJSON = path.join(albumDir, "photos.json");
    const imagesDir = getAlbumImagesDir(albumUUID);
    const legacyImagesDir = path.join(albumDir, "images");
    const exportBase = getExportBase(albumUUID);
    const libraryRoot = getLibraryRoot();

    console.log("exportTopN paths:", { imagesDir, exportBase });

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
    photos.forEach((p) => {
      p.originalName = path.parse(p.original_filename).name;
      p.exportedFilename = buildExportedFilename(p);
    });

    let filtered = photos;
    if (persons.length > 0) {
      filtered = photos.filter((p) => {
        const names = Array.isArray(p.persons) ? p.persons : [];
        return persons.every((name) => names.includes(name));
      });
    }

    const personKey = persons.length > 0 ? persons.join("_") : "all";
    const personDir = path.join(exportBase, personKey);
    await fs.ensureDir(personDir);

    const uniqueMap = new Map();
    const sources = await albumSources(filtered);
    const context = {albumUUID, imagesDir, sources, ...options};
    const stats = exportCounts();

    for (const attr of AESTHETIC_ATTRIBUTES) {
      const topPhotos = topPhotosForScore(filtered, attr, topN);
      const attrDir = path.join(personDir, attr);
      await fs.ensureDir(attrDir);
      for (const photo of topPhotos) {
        const name = photo.exportedFilename;
        await countAttempt(stats, async () => {
          if (!uniqueMap.has(name)) uniqueMap.set(name, await albumImage(context, photo));
          return copyAlbumSelection(uniqueMap.get(name), path.join(attrDir, name), 'score/' + albumUUID + '/' + personKey + '/' + attr, options);
        }, name);
      }
    }

    // Save all unique photos for this person
    const personAllDir = path.join(personDir, "_all");
    await fs.ensureDir(personAllDir);
    for (const [filename, src] of uniqueMap.entries()) {
      const dest = path.join(personAllDir, filename);
      await countAttempt(stats, () => copyAlbumSelection(src, dest, "person-all/" + albumUUID + "/" + personKey, options), filename);
    }

    // Maintain album-wide _all directory with uniques from every person
    const albumAllDir = path.join(exportBase, "_all");
    await fs.ensureDir(albumAllDir);
    for (const [filename, src] of uniqueMap.entries()) {
      const dest = path.join(albumAllDir, filename);
      await countAttempt(stats, () => copyAlbumSelection(src, dest, "export-all/" + albumUUID, options), filename);
    }

    return exportResponse(res, stats, personDir);
  } catch (err) {
    console.error("exportTopN error:", err);
    return res
      .status(500)
      .json({ errors: [{ detail: "Internal Server Error" }] });
  }
}
