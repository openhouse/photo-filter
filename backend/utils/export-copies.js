import {cloneFile} from './clone-file.js';
import {ensureAlbumImageMaterialized} from './materialize-album-image.js';
import {copyPolicy} from '../storage/materialize.js';

export function exportOptions(body = {}) {
  return {refresh: body.refreshRenditions === true, policy: copyPolicy(body.copyPolicy)};
}

export function exportCounts() {
  return {total:0, cloned:0, copied:0, reused:0, unknown:0, missing:0, failed:0, skipped:0, errors:0, issues:[]};
}

export async function countAttempt(counts, fn, item) {
  counts.total++;
  try {
    const receipt = await fn();
    const outcome = receipt?.outcome || 'missing';
    counts[outcome]++;
    if (outcome === "missing" && counts.issues.length < 100) counts.issues.push({item, code:"ENOENT"});
    if (outcome === 'reused') counts.skipped++;
    return receipt;
  } catch (error) {
    counts.errors++;
    if (counts.issues.length < 100) counts.issues.push({item, code:error.code || "EIO", message:error.message});
    counts[error.code === 'ERENDITIONCONFLICT' ? 'unknown' : 'failed']++;
    console.warn('Photo export held', error.code, error.message);
    return null;
  }
}

export function exportResponse(res, counts, destination) {
  const incomplete = counts.missing + counts.errors > 0;
  return res.status(incomplete ? 409 : 200).json({complete: !incomplete,
    message: (incomplete ? 'Export incomplete at ' : 'Export complete at ') + destination, stats: counts});
}

export async function copyAlbumSelection(album, dest, role, options) {
  if (!album) return null;
  return cloneFile(album.path, dest, {role, assetId:album.receipt.assetId, resource:album.receipt.resource, ...options});
}

export function albumImage(context, photo) {
  return ensureAlbumImageMaterialized({...context, exportedName:photo.exportedFilename});
}
