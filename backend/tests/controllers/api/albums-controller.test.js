import {jest} from '@jest/globals';
import httpMocks from 'node-mocks-http';

const sample = [{uuid:'album-1',title:'Album 1'}, {uuid:'album-2',title:'Album 2'}];
jest.unstable_mockModule('../../../utils/albums-store.js', () => ({
  ensureAlbumsExported: jest.fn().mockResolvedValue(undefined),
  readExportStatus: jest.fn().mockResolvedValue({status:'ready'}),
  readJsonWithRetry: jest.fn().mockResolvedValue(sample),
  albumsPaths: {albumsPath:'synthetic/albums.json'},
  EXPORT_RETRY_AFTER_SECONDS: 1,
  isTransientJsonError: () => false,
}));
const {getAlbumsData} = await import('../../../controllers/api/albums-controller.js');

test('returns the exported album index in JSON:API format', async () => {
  const res = httpMocks.createResponse();
  await getAlbumsData(httpMocks.createRequest(),res);
  expect(res.statusCode).toBe(200);
  expect(res._getJSONData().data.map(({type,id,attributes}) => [type,id,attributes.title]))
    .toEqual([['album','album-1','Album 1'],['album','album-2','Album 2']]);
});
