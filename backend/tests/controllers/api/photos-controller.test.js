import httpMocks from 'node-mocks-http';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import {getPhotosByAlbumData} from '../../../controllers/api/photos-controller.js';
import {clearStatus} from '../../../utils/export-status.js';

const albumUUID = 'fixture-album';
const photos = ['photo1','photo2'].map((name, i) => ({
  uuid:'photo-' + (i+1), original_filename:name + '.jpg', score:{overall:.9-i/10},
  date:'2025-05-30T23:35:13.160Z', persons:[i ? 'Bob':'Alice'],
}));
let root, metadata, statusDir, previous;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(),'pf-api-'));
  const config = {PF_LOCAL_ROOT:root, PF_EXPORT_ROOT:path.join(root,'exports'), PF_LIBRARY_ROOT:path.join(root,'library'),
    PF_ALBUM_METADATA_ROOT:path.join(root,'metadata')};
  previous = Object.fromEntries(Object.keys(config).map(key => [key,process.env[key]]));
  Object.assign(process.env,config);
  metadata = path.join(config.PF_ALBUM_METADATA_ROOT,'albums',albumUUID);
  statusDir = path.join(config.PF_EXPORT_ROOT,albumUUID);
  await Promise.all([fs.ensureDir(metadata), fs.ensureDir(statusDir)]);
  clearStatus(albumUUID);
});
afterEach(async () => {
  clearStatus(albumUUID);
  for (const [key,value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await fs.remove(root);
});
async function get(query = {}) {
  const res = httpMocks.createResponse();
  await getPhotosByAlbumData(httpMocks.createRequest({params:{albumUUID},query}),res);
  return res;
}
test('returns photos in score order with asset IDs and persons', async () => {
  await fs.writeJson(path.join(metadata,'photos.json'),photos);
  const res = await get({sort:'score.overall',order:'desc'});
  expect(res.statusCode).toBe(200);
  const {data} = res._getJSONData();
  expect(data.map(p => p.id)).toEqual(['photo-1','photo-2']);
  expect(data[0]).toMatchObject({type:'photo',attributes:{originalName:'photo1',score:{overall:.9}}});
});
test('returns 202 and the next preparation action before metadata exists', async () => {
  await fs.writeJson(path.join(statusDir,'status.json'),{status:'needs-prep'});
  const res = await get();
  expect(res.statusCode).toBe(202);
  expect(res.getHeader('X-PF-Album-Count')).toBe('0');
  expect(res._getJSONData().meta.exportStatus.status).toBe('needs-prep');
  expect(res._getJSONData().meta.nextSteps.prepareQuery).toContain('prepare=1');
});
test('serves a verified prepared album when the query asks for preparation', async () => {
  await fs.writeJson(path.join(metadata,'photos.json'),photos.slice(0,1));
  await fs.writeJson(path.join(statusDir,'status.json'),{status:'ready',materializationVersion:1});
  const res = await get({prepare:'1'});
  expect(res.statusCode).toBe(200);
  expect(res.getHeader('X-PF-Export-Status')).toBe('ready');
  expect(res.getHeader('X-PF-Album-Count')).toBe('1');
  expect(res.getHeader('Link')).toBe('</api/albums/' + albumUUID + '/status>; rel="status"');
  expect(res._getJSONData().data).toHaveLength(1);
});

test('reports a legacy ready status with unverified clone counts as needing preparation', async () => {
  await fs.writeJson(path.join(metadata,'photos.json'),photos);
  await fs.writeJson(path.join(statusDir,'status.json'),{status:'ready',materialization:{cloned:100}});
  const res = await get();
  expect(res._getJSONData().meta.exportStatus).toMatchObject({status:'needs-prep',previousStatus:'ready',
    materialization:null,historicalMaterialization:{cloned:100}});
});
