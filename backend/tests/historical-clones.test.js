import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {adoptHistoricalClone, materialize} from '../storage/materialize.js';
import {strictClone} from '../storage/native.js';

const onMac = process.platform === 'darwin' ? test : test.skip;
const id = async file => {
  const s = await fs.lstat(file,{bigint:true});
  return {dev:String(s.dev),ino:String(s.ino)};
};
onMac('adopts only the pinned physical clone and reuses it after the old file has been released', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'historical-adoption-'));
  try {
    const src = path.join(root,'library.jpg'), dest = path.join(root,'album.jpg'), old = path.join(root,'prior.jpg');
    const image = Buffer.alloc(1024*1024,0x33);
    await fs.writeFile(src,image); await fs.writeFile(old,image); await fs.writeFile(dest,image);
    const proof = {role:'album/A',assetId:'one',resource:'dated/one.jpg',sha256:createHash('sha256').update(image).digest('hex'),
      libraryId:await id(src),destinationId:await id(dest),displaced:{id:await id(old),path:old}};
    const conflict = {code:'ERENDITIONCONFLICT'};
    await expect(adoptHistoricalClone(src,dest,proof)).rejects.toMatchObject(conflict);
    await fs.unlink(dest); await strictClone(src,dest);
    await expect(adoptHistoricalClone(src,dest,proof)).rejects.toMatchObject(conflict);
    proof.destinationId = await id(dest);
    await expect(adoptHistoricalClone(src,dest,{...proof,sha256:'different'})).rejects.toMatchObject(conflict);
    await expect(adoptHistoricalClone(src,dest,{...proof,displaced:{id:proof.libraryId,path:src}})).rejects.toMatchObject(conflict);
    const saved = await adoptHistoricalClone(src,dest,proof);
    expect(saved).toMatchObject({primitive:'verified-existing-clone',destination:proof.destinationId,displaced:proof.displaced.id});
    await fs.unlink(old);
    expect((await adoptHistoricalClone(src,dest,proof)).operationId).toBe(saved.operationId);
    await expect(adoptHistoricalClone(src,dest,{...proof,role:'export-all/A'})).rejects.toMatchObject(conflict);
    expect((await materialize(src,dest,{assetId:proof.assetId,resource:proof.resource,role:proof.role})).outcome).toBe('reused');
    await fs.writeFile(dest,'edited');
    await expect(adoptHistoricalClone(src,dest,proof)).rejects.toMatchObject(conflict);
    expect((await fs.readFile(src)).equals(image)).toBe(true);
  } finally {await fs.rm(root,{force:true,recursive:true});}
},30000);
