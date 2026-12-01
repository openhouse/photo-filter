import express from 'express';
import request from 'supertest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {exportAll} from '../controllers/api/export-all.js';
import {exportTopN, topPhotosForScore} from '../controllers/api/export-top-n.js';
import {getPhotosByAlbumData} from '../controllers/api/photos-controller.js';
import {createImagesMiddleware} from '../middleware/images.js';
import {strictClone} from '../storage/native.js';
import {materialize} from '../storage/materialize.js';
import {adoptAlbumCopies} from '../scripts/adopt-historical-clones.mjs';

const base = '20200102T030405000000Z-same';
const names = [base+'.jpg', base+'-12.jpg'];
const members = ['asset-A','asset-B'].map(uuid => ({uuid,original_filename:'same.jpg',date:'2020-01-02T03:04:05Z',persons:[]}));
const album = 'synthetic-pairs';
let root, previous, exportsDir;
test('preserves fractional modification time when an ordinary copy is required',async()=>{
  const src=path.join(root,'source-fraction.jpg'),dst=path.join(root,'copied-fraction.jpg');
  await fs.writeFile(src,'synthetic image bytes');
  await fs.utimes(src,'1700000000.123789','1700000000.123789');
  const before=await fs.stat(src,{bigint:true});
  const clone=async()=>{throw Object.assign(new Error('different fixture volumes'),{code:'EXDEV'});};
  const result=await materialize(src,dst,{clone,policy:'allow-copy'});
  expect(result.outcome).toBe('copied');
  const after=await fs.stat(dst,{bigint:true});
  expect(Math.abs(Number(after.mtimeNs-before.mtimeNs))).toBeLessThanOrEqual(2000);
});
const app = express().use(express.json());
app.post('/api/albums/:albumUUID/export-all',exportAll);
app.post('/api/albums/:albumUUID/export-top-n',exportTopN);
app.get('/api/albums/:albumUUID/photos',getPhotosByAlbumData);
app.get('/images/:albumUUID/:imageName',createImagesMiddleware());
test('reopens the same ranked album edition through a person’s ordinary Top N export', async () => {
  const photos = members.map((row, index) => ({...row, persons:['Fixture person'], score:{overall:index + 1}}));
  const metadata = path.join(process.env.PF_ALBUM_METADATA_ROOT, 'albums', album, 'photos.json');
  await fs.writeFile(metadata, JSON.stringify(photos));
  const expected = topPhotosForScore(photos, 'overall', 1);
  expect(expected.map(photo => photo.uuid)).toEqual([members[1].uuid]);
  const url = '/api/albums/' + album + '/export-top-n';
  const params = {n:1, persons:['Fixture person']};
  await request(app).post(url).send(params).expect(200);
  const folder = path.join(exportsDir, album, 'Fixture person', 'overall');
  const destination = path.join(folder, names[1]);
  const identity = await fs.stat(destination, {bigint:true});
  expect(await fs.readFile(destination, 'utf8')).toBe(expected[0].uuid);
  const repeated = await request(app).post(url).send(params).expect(200);
  expect(repeated.body.stats.reused).toBe(repeated.body.stats.total);
  expect((await fs.stat(destination, {bigint:true})).ino).toBe(identity.ino);
  expect((await fs.readdir(folder)).filter(name => name.endsWith('.jpg'))).toEqual([names[1]]);
});
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(),'pf-collision-'));
  exportsDir = path.join(root,'exports');
  const config = {PF_LIBRARY_ROOT:path.join(root,'library'),PF_LOCAL_ROOT:root, PF_EXPORT_ROOT:exportsDir,
    PF_ALBUM_METADATA_ROOT:path.join(root,'metadata'),PHOTO_COPY_POLICY:'allow-copy'};
  previous = Object.fromEntries(Object.keys(config).map(key => [key,process.env[key]]));
  Object.assign(process.env,config);
  const dated = path.join(config.PF_LIBRARY_ROOT,'2020/01/02');
  const meta = path.join(config.PF_ALBUM_METADATA_ROOT,'albums',album);
  await fs.mkdir(dated,{recursive:true});
  await fs.mkdir(meta,{recursive:true});
  await fs.writeFile(path.join(meta,'photos.json'),JSON.stringify(members));
  const rows = [];
  for (let i = 0; i < names.length; i++) {
    const relative = '2020/01/02/' + names[i];
    await fs.writeFile(path.join(dated,names[i]),members[i].uuid);
    rows.push([relative.toLowerCase(),relative,members[i].uuid]);
  }
  const setup = "import json,sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute('CREATE TABLE export_data(filepath_normalized TEXT PRIMARY KEY, filepath TEXT, uuid TEXT)'); db.executemany('INSERT INTO export_data VALUES(?,?,?)',json.load(sys.stdin)); db.commit();db.close()";
  execFileSync('python3',['-c',setup,path.join(config.PF_LIBRARY_ROOT,'.osxphotos_export.db')],{input:JSON.stringify(rows)});
});
afterEach(async () => {
  for (const [k,v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await fs.rm(root,{recursive:true,force:true});
});

test('uses producer disambiguation in the photo list, lazy route, and Export All; preserves an edited output',async () => {
  const photos = await request(app).get('/api/albums/'+album+'/photos').expect(200);
  expect(photos.body.data.map(p => p.attributes.exportedFilename).sort()).toEqual([...names].sort());
  await request(app).get('/images/'+album+'/'+names[1]).expect(200);
  const url = '/api/albums/'+album+'/export-all';
  const made = await request(app).post(url).send({}).expect(200);
  expect(made.body.stats.cloned + made.body.stats.copied).toBe(2);
  for (let i = 0; i < names.length; i++) {
    expect(await fs.readFile(path.join(exportsDir,album,'_all',names[i]),'utf8')).toBe(members[i].uuid);
  }
  const edited = path.join(exportsDir,album,'_all',names[0]);
  await fs.writeFile(edited,'curator-edit');
  const held = await request(app).post(url).send({refreshRenditions:true}).expect(409);
  expect(held.body.stats).toMatchObject({unknown:1,reused:1});
  expect(held.body.stats.issues[0].code).toBe('ERENDITIONCONFLICT');
  expect(await fs.readFile(edited,'utf8')).toBe('curator-edit');
});

test('a missing Photos edit is held without substituting the indexed original',async () => {
  const url = '/api/albums/'+album+'/export-all';
  await request(app).post(url).send({}).expect(200);
  const metadata = path.join(process.env.PF_ALBUM_METADATA_ROOT,'albums',album,'photos.json');
  await fs.writeFile(metadata,JSON.stringify([{...members[0],hasadjustments:true}]));
  const response = await request(app).post(url).send({refreshRenditions:true}).expect(409);
  expect(response.body.stats).toMatchObject({total:1,missing:1,cloned:0,copied:0});
  expect(await fs.readFile(path.join(exportsDir,album,'_all',names[0]),'utf8')).toBe('asset-A');
});

(process.platform === 'darwin' ? test : test.skip)('reopens a retained older edition while ordinary Export All preserves both versions', async () => {
  const name=names[0], resource='2020/01/02/'+name, adjusted=resource.replace(/\.jpg$/, '_edited.jpg');
  const library=process.env.PF_LIBRARY_ROOT, keeper=path.join(library,resource), active=path.join(library,adjusted);
  const metadata=path.join(process.env.PF_ALBUM_METADATA_ROOT,'albums',album,'photos.json');
  const member={...members[0],hasadjustments:true}, original=Buffer.alloc(512*1024,0x74), edit=Buffer.alloc(original.length,0x66);
  await fs.writeFile(metadata,JSON.stringify([member]));await fs.writeFile(keeper,original);await fs.writeFile(active,edit);
  const insert="import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute('INSERT INTO export_data VALUES(?,?,?)',(sys.argv[2].lower(),sys.argv[2],sys.argv[3])); db.commit();db.close()";
  execFileSync('python3',['-c',insert,path.join(library,'.osxphotos_export.db'),adjusted,member.uuid]);
  const id=async f=>{const s=await fs.stat(f,{bigint:true});return {dev:String(s.dev),ino:String(s.ino)};};
  const old=path.join(root,'previous-album.jpg'), dest=path.join(root,'albums',album,'images',name);
  await fs.mkdir(path.dirname(dest),{recursive:true});await fs.writeFile(old,original);await strictClone(keeper,dest);
  const proof={albumUUID:album,filename:name,assetId:member.uuid,resource,selectedResource:adjusted,
    sha256:createHash('sha256').update(original).digest('hex'),libraryId:await id(keeper),
    copies:[{kind:'album',destinationId:await id(dest),displaced:{id:await id(old),path:old}}]};
  await expect(adoptAlbumCopies({...proof,assetId:'another asset'})).rejects.toThrow();
  await expect(adoptAlbumCopies({...proof,resource:'2020/01/02/missing.jpg'})).rejects.toThrow();
  await expect(adoptAlbumCopies({...proof,selectedResource:resource})).rejects.toThrow();
  expect((await adoptAlbumCopies(proof))[0]).toMatchObject({role:'retained-album/'+album,resource,selectedResource:adjusted});
  await fs.unlink(old);
  const url='/api/albums/'+album+'/export-all';
  for (const refreshRenditions of [false,true]) {
    const res=await request(app).post(url).send({refreshRenditions}).expect(409);
    expect(res.body.stats).toMatchObject({unknown:1,cloned:0,copied:0});
    expect(await id(dest)).toEqual(proof.copies[0].destinationId);
  }
  const script=new URL('../scripts/adopt-historical-clones.mjs',import.meta.url).pathname;
  const input=path.join(root,'retained.json');await fs.writeFile(input,JSON.stringify(proof));
  const emptyProfile=path.join(root,'isolated.env');await fs.writeFile(emptyProfile,'');
  const verified=JSON.parse(execFileSync(process.execPath,[script,'--verify-retained',input],{
    encoding:'utf8',env:{...process.env,PF_ENV_FILE:emptyProfile}}));
  expect(verified[0]).toMatchObject({outcome:'verified-retained',resource,selectedResource:adjusted});
  expect(await fs.readFile(dest)).toEqual(original);expect(await fs.readFile(active)).toEqual(edit);
  await fs.writeFile(dest,Buffer.from('later curator edit'));
  await expect(adoptAlbumCopies(proof,{verifyRetained:true})).rejects.toMatchObject({code:'ERENDITIONCONFLICT'});
  expect(await fs.readFile(keeper)).toEqual(original);
},30000);
