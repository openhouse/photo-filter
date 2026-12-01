import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {getLibraryRoot, getLibraryPathForExportedName, getAlbumMetadataRoot} from '../config/storage-paths.js';
import {buildExportedFilename} from './exported-filename.js';
import {cloneFile} from './clone-file.js';
import {readAssetTag} from '../storage/native.js';

const resolver = fileURLToPath(new URL('../scripts/resolve_exported_renditions.py', import.meta.url));
const conflict = msg => Object.assign(new Error(msg), {code:'ERENDITIONCONFLICT'});

function resolveSources(root, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PF_PYTHON || 'python3', [resolver, root], {stdio:['pipe','pipe','pipe']});
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error('Could not verify the OSXPhotos export index: ' + stderr));
      try { resolve(JSON.parse(stdout)); } catch (err) { reject(err); }
    });
    child.stdin.end(JSON.stringify(requests));
  });
}

// Historical reads must name the precise producer row, even when a similarly
// named current rendition would resolve through a normal album request.
export async function indexedAlbumEdition(assetId, resource) {
  if (typeof assetId !== 'string' || !assetId || typeof resource !== 'string' ||
      !resource.split('/').every(part => part && part !== '.' && part !== '..') || resource.includes('\0')) {
    throw conflict('Invalid historical library edition');
  }
  const [entry] = await resolveSources(getLibraryRoot(), [{uuid:assetId, relative:resource, requireExact:true}]);
  if (entry?.relative !== resource || entry.assetId !== assetId) throw conflict('Historical library edition is missing');
  return entry;
}

export async function albumSources(photos) {
  const root = getLibraryRoot();
  const requests = photos.map(photo => {
    const name = buildExportedFilename(photo);
    if (!name || name !== path.basename(name)) throw conflict('Missing or invalid exported filename');
    return {name, uuid:photo.uuid || null, edited:photo.hasadjustments === true, relative:path.relative(root, getLibraryPathForExportedName(name))};
  });
  const rows = await resolveSources(root, requests);
  const map = new Map();
  requests.forEach(({name, uuid}, i) => {
    const entry = rows[i];
    const filename = entry ? entry.filename || path.basename(entry.relative) : name;
    photos[i].exportedFilename = filename;
    const previous = map.get(filename);
    const collision = previous && previous.uuid !== uuid;
    map.set(filename, {uuid, entry, ambiguous: Boolean(collision || previous?.ambiguous)});
  });
  return map;
}

export async function ensureAlbumImageMaterialized({albumUUID, exportedName, imagesDir, sources, refresh=false, policy, logger}) {
  if (!exportedName || path.basename(exportedName) !== exportedName) return null;
  if (!sources) {
    // The lazy route resolves only the requested asset. It does not read the
    // entire library or infer Photos identity from a filename alone.
    const json = await fs.readFile(path.join(getAlbumMetadataRoot(), 'albums', albumUUID, 'photos.json'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!json) return null;
    const photos = JSON.parse(json).filter(p => {
      const expected = buildExportedFilename(p);
      if (!expected) return false;
      const stem = path.parse(expected).name;
      return expected === exportedName || exportedName.startsWith(stem + '-') || exportedName.startsWith(stem + ' (');
    });
    if (!photos.length) return null;
    sources = await albumSources(photos);
    if (!sources.has(exportedName) && photos.length === 1 && buildExportedFilename(photos[0]) === exportedName) {
      exportedName = photos[0].exportedFilename;
    }
  }
  const source = sources.get(exportedName);
  if (source?.ambiguous) throw conflict('Two album members claim the same filename: ' + exportedName);
  if (!source?.entry) return null;
  const src = path.join(getLibraryRoot(), source.entry.relative);
  const assetId = source.entry.assetId || readAssetTag(src)?.assetId;
  if (source.uuid && assetId !== source.uuid) throw conflict('Unverified Photos identity for ' + exportedName);
  const destination = path.join(imagesDir, exportedName);
  const receipt = await cloneFile(src, destination, {assetId, resource:source.entry.relative, role:'album/' + albumUUID,
    refresh, policy, logger});
  return {path:destination, method:receipt.outcome, receipt};
}
