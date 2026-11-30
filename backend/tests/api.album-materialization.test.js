import express from 'express';
import request from 'supertest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {exportAll} from '../controllers/api/export-all.js';
import {getPhotosByAlbumData} from '../controllers/api/photos-controller.js';
import {createImagesMiddleware} from '../middleware/images.js';

const base = '20200102T030405000000Z-same';
const names = [base+'.jpg', base+'-12.jpg'];
const members = ['asset-A','asset-B'].map(uuid => ({uuid,original_filename:'same.jpg',date:'2020-01-02T03:04:05Z',persons:[]}));
const album = 'synthetic-pairs';
let root, previous, exportsDir;
const app = express().use(express.json());
app.post('/api/albums/:albumUUID/export-all',exportAll);
app.get('/api/albums/:albumUUID/photos',getPhotosByAlbumData);
app.get('/images/:albumUUID/:imageName',createImagesMiddleware());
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
