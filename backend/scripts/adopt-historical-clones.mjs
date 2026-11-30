// Bind already exchanged files to the current OSXPhotos index and export journals.
// Reads one private manifest from disk. Ordinary export never invokes adoption.
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {albumSources} from '../utils/materialize-album-image.js';
import {adoptHistoricalClone} from '../storage/materialize.js';
import {getAlbumMetadataRoot, getAlbumImagesDir, getLibraryRoot, getExportBase} from '../config/storage-paths.js';

function component(value) {
  return typeof value === 'string' && value !== '' && value !== '.' && value !== '..' && path.basename(value) === value;
}
export async function adoptAlbumCopies(proof) {
  const {albumUUID, filename, copies} = proof;
  if (!component(albumUUID) || !component(filename) || !Array.isArray(copies) || !copies.length ||
      copies.length > 2 || new Set(copies.map(c => c.kind)).size !== copies.length ||
      copies.some(c => !['album','export-all'].includes(c.kind) || !path.isAbsolute(c.displaced?.path || ''))) {
    throw new Error('Invalid historical album manifest');
  }
  const metadata = path.join(getAlbumMetadataRoot(),'albums',albumUUID,'photos.json');
  const member = (await albumSources(JSON.parse(await fs.readFile(metadata,'utf8')))).get(filename);
  if (!member?.entry || member.ambiguous || !proof.assetId || member.uuid !== proof.assetId ||
      member.entry.assetId !== proof.assetId || member.entry.relative !== proof.resource) {
    throw new Error('Historical asset or selected rendition differs from the current album index');
  }
  const source = path.join(getLibraryRoot(), member.entry.relative);
  const receipts = [];
  for (const copy of copies) {
    const directory = copy.kind === 'album' ? getAlbumImagesDir(albumUUID) : path.join(getExportBase(albumUUID),'_all');
    const receipt = await adoptHistoricalClone(source, path.join(directory,filename), {
      assetId:proof.assetId, resource:proof.resource, sha256:proof.sha256, libraryId:proof.libraryId,
      role:copy.kind+'/'+albumUUID, destinationId:copy.destinationId, displaced:copy.displaced});
    receipts.push(receipt);
  }
  return receipts;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('Usage: node backend/scripts/adopt-historical-clones.mjs manifest.json');
  console.log(JSON.stringify(await adoptAlbumCopies(JSON.parse(await fs.readFile(process.argv[2],'utf8')))));
}
