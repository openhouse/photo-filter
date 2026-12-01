// Bind already exchanged files to the current OSXPhotos index and export journals.
// Reads one private manifest from disk. Ordinary export never invokes adoption.
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {albumSources, indexedAlbumEdition} from '../utils/materialize-album-image.js';
import {adoptHistoricalClone, verifyRetainedAlbumClone} from '../storage/materialize.js';
import {getAlbumMetadataRoot, getAlbumImagesDir, getLibraryRoot, getExportBase} from '../config/storage-paths.js';

function component(value) {
  return typeof value === 'string' && value !== '' && value !== '.' && value !== '..' && path.basename(value) === value;
}
export async function adoptAlbumCopies(proof, {verifyRetained=false} = {}) {
  const {albumUUID, filename, copies} = proof;
  if (!component(albumUUID) || !component(filename) || !Array.isArray(copies) || !copies.length ||
      copies.length > 2 || new Set(copies.map(c => c.kind)).size !== copies.length ||
      copies.some(c => !['album','export-all'].includes(c.kind) || (!verifyRetained && !path.isAbsolute(c.displaced?.path || '')))) {
    throw new Error('Invalid historical album manifest');
  }
  const metadata = path.join(getAlbumMetadataRoot(),'albums',albumUUID,'photos.json');
  const member = (await albumSources(JSON.parse(await fs.readFile(metadata,'utf8')))).get(filename);
  const retained = proof.selectedResource !== undefined;
  if (!member?.entry || member.ambiguous || !proof.assetId || member.uuid !== proof.assetId ||
      member.entry.assetId !== proof.assetId || member.entry.relative !== (retained ? proof.selectedResource : proof.resource) ||
      (retained && proof.selectedResource === proof.resource) || (verifyRetained && !retained)) {
    throw new Error('Historical asset or selected rendition differs from the current album index');
  }
  const edition = retained ? await indexedAlbumEdition(proof.assetId, proof.resource) : member.entry;
  const source = path.join(getLibraryRoot(), edition.relative);
  const receipts = [];
  for (const copy of copies) {
    const directory = copy.kind === 'album' ? getAlbumImagesDir(albumUUID) : path.join(getExportBase(albumUUID),'_all');
    const verify = verifyRetained ? verifyRetainedAlbumClone : adoptHistoricalClone;
    const receipt = await verify(source, path.join(directory,filename), {
      assetId:proof.assetId, resource:proof.resource, sha256:proof.sha256, libraryId:proof.libraryId,
      role:(retained ? 'retained-' : '')+copy.kind+'/'+albumUUID, destinationId:copy.destinationId,
      displaced:copy.displaced, ...(retained ? {selectedResource:proof.selectedResource} : {})});
    receipts.push(receipt);
  }
  return receipts;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const verifyRetained = args.length === 2 && args[0] === '--verify-retained';
  if (args.length !== 1 && !verifyRetained) throw new Error('Usage: node backend/scripts/adopt-historical-clones.mjs [--verify-retained] manifest.json');
  console.log(JSON.stringify(await adoptAlbumCopies(JSON.parse(await fs.readFile(args.at(-1),'utf8')), {verifyRetained})));
}
