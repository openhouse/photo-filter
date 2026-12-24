import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Isolate the suite before the first storage module loads. Never read an installed .env.
process.env.PF_ENV_FILE = path.join(os.tmpdir(), "no-profile-" + process.pid);
const { syncPeople } = await import("../backend/scripts/sync-people.mjs");
const { createPeopleIndexService } = await import("../backend/services/people-index.js");
const id = "A1234567-89AB-CDEF-0123-456789ABCDEF";
const source = {
  uuid: id,
  original_filename: "same.jpg",
  file_basename: "one.jpg",
  persons: ["Old"],
  rating: 3,
};
const response = (names) => ({ librarySha256: "a".repeat(64), rows: [[id, "same.jpg", names]] });
async function fixture(
  t,
  rows = [[source], [{ ...source, persons: ["Other"], face_names: ["Past"] }]],
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pf-names-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  process.env.PF_LOCAL_ROOT = root;
  process.env.PF_PEOPLE_METADATA_ROOT = root;
  const files = [];
  for (const [n, data] of rows.entries()) {
    const file = path.join(root, "albums", String(n), "photos.json");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(data));
    files.push(file);
  }
  const lookup = async () => {
    const index = createPeopleIndexService({ cacheDir: null });
    return (await index.resolve(["one.jpg", "20260622T101112123456Z-same.jpg"])).data.map(
      ({ people }) => people,
    );
  };
  const sync = (value = response(["New"]), opts) =>
    syncPeople({
      readLibrary: async (ids) => {
        assert.deepEqual(ids, [id]);
        return value;
      },
      ...opts,
    });
  const publish = async (names) => {
    const v = response(names);
    return sync(v, { apply: (await sync(v)).planSha256 });
  };
  return { files, root, lookup, sync, publish };
}

test("dry run writes nothing, publication changes exact and alias answers across all album copies", async (t) => {
  const { root, files, lookup, sync, publish } = await fixture(t);
  const before = await Promise.all(files.map((f) => fs.readFile(f)));
  const plan = await sync();
  assert.equal(plan.assets, 1);
  assert.equal(plan.changedAssets, 1);
  assert.equal(plan.changedRows, 2);
  assert.doesNotMatch(JSON.stringify(plan), /New|Old|Past|Other|same.jpg/);
  assert.deepEqual(await fs.readdir(root), ["albums"]);
  assert.equal((await publish(["New"])).published, true);
  assert.deepEqual(await lookup(), [["New"], ["New"]]);
  assert.deepEqual(await Promise.all(files.map((f) => fs.readFile(f))), before);
  assert.equal((await sync()).changedAssets, 0);
  assert.equal((await publish(["New"])).published, false);
  const current = path.join(root, ".people-sync", "current.json");
  const first = await fs.readFile(current);
  assert.equal((await fs.stat(current)).mode & 0o777, 0o600);
  await publish([]);
  assert.deepEqual(await lookup(), [[], []]);
  const { previousSha256 } = JSON.parse(await fs.readFile(current));
  assert.deepEqual(
    await fs.readFile(path.join(root, ".people-sync", previousSha256 + ".json")),
    first,
  );
});

test("reject stale dry runs, changed libraries, removed assets and original-name disagreement", async (t) => {
  const { sync, publish, lookup } = await fixture(t);
  const apply = (await sync()).planSha256;
  await assert.rejects(sync(response(["Different"]), { apply }), /STALE_PLAN/);
  await publish(["OK"]);
  for (const rows of [
    [],
    [[id, "wrong.jpg", []]],
    [[id, "same.jpg", [1]]],
    [...response([]).rows, ...response([]).rows],
  ]) {
    await assert.rejects(sync({ ...response([]), rows }));
  }
  await assert.rejects(sync({ ...response([]), librarySha256: "b".repeat(64) }), /LIBRARY/);
  assert.deepEqual(await lookup(), [["OK"], ["OK"]]);
});

test("source drift suspends overlay until new preview and verified apply, even for same names", async (t) => {
  const { files, sync, publish, lookup } = await fixture(t);
  await publish(["New"]);
  await fs.appendFile(files[1], " ");
  await assert.rejects(lookup(), /PEOPLE_SYNC_STALE/);
  assert.equal((await sync()).sourceChanged, true);
  assert.equal((await publish(["New"])).published, true);
  assert.deepEqual(await lookup(), [["New"], ["New"]]);
});

test("a partial publication leaves the previous edition intact, tampering is detected", async (t) => {
  const { root, publish, lookup } = await fixture(t);
  await publish(["New"]);
  await fs.writeFile(path.join(root, ".people-sync", "partial.tmp"), "{");
  assert.deepEqual(await lookup(), [["New"], ["New"]]);
  const file = path.join(root, ".people-sync", "current.json");
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("New", "Bad"));
  await assert.rejects(lookup(), /PEOPLE_SYNC_CORRUPT/);
});

test("duplicate filename key for distinct UUIDs fails before reading the library", async (t) => {
  const { sync } = await fixture(t, [[source, { ...source, uuid: "B" + id.slice(1) }]]);
  await assert.rejects(sync(), /AMBIGUOUS/);
});

test("Python adapter reads persons including retractions without modified-since filtering", () => {
  const code = `
from people_by_uuid import collect
class Photo:
    uuid = "one"
    original_filename = "a.jpg"
    intrash = False
    persons = []
class DB:
    library_path = '/fake'
    def get_photo(self, uuid):
        return Photo() if uuid == 'one' else None
assert collect(DB(),["one"])['rows']==[["one","a.jpg",[]]]
Photo.persons = ["Corrected"]
assert collect(DB(),["one"])['rows']==[["one","a.jpg",["Corrected"]]]
for key in ('missing','one'):
    Photo.intrash = True
    try:
        collect(DB(),[key])
    except ValueError:
        continue
    raise AssertionError('missing or trashed assets must fail closed')`;
  const run = spawnSync("python3", ["-B", "-c", code], {
    cwd: fileURLToPath(new URL("../backend/scripts/", import.meta.url)),
  });
  assert.equal(run.status, 0, String(run.stderr));
});

test("an old pinned generation stays coherent until durable verification and restart", async (t) => {
  const { root, publish, files } = await fixture(t);
  const service = () => createPeopleIndexService({ cacheDir: path.join(root, ".people-index-v1") });
  const client = service();
  const old = await client.resolve(["one.jpg"]);
  assert.deepEqual(old.data[0].people, ["Old", "Other", "Past"]);
  await publish(["Name A", "Name B"]);
  const pin = { refresh: "snapshot", expectedCorpusSha256: old.meta.corpusSha256 };
  assert.deepEqual((await client.resolve(["one.jpg"], pin)).data, old.data);
  const first = await client.resolve(["one.jpg"]);
  assert.deepEqual(first.data[0].people, ["Name A", "Name B"]);
  assert.notEqual(first.meta.corpusSha256, old.meta.corpusSha256);
  await assert.rejects(client.resolve(["one.jpg"], pin));
  assert.deepEqual((await service().resolve(["one.jpg"])).data, first.data);
  await publish(["Name B"]);
  const fresh = await service().resolve(["one.jpg"]);
  assert.notEqual(fresh.meta.corpusSha256, first.meta.corpusSha256);
  assert.deepEqual(fresh.data[0].people, ["Name B"]);
  await fs.appendFile(files[0], " ");
  await assert.rejects(service().resolve(["one.jpg"]), /PEOPLE_SYNC_STALE/);
});

test("a racing exporter or a concurrent apply cannot publish against changed evidence", async (t) => {
  const { root, files, sync, lookup } = await fixture(t);
  const apply = (await sync()).planSha256;
  await assert.rejects(
    sync(undefined, {
      apply,
      readLibrary: async () => {
        await fs.appendFile(files[0], " ");
        return response(["New"]);
      },
    }),
    /STALE_PLAN/,
  );
  await assert.rejects(fs.lstat(path.join(root, ".people-sync")), { code: "ENOENT" });
  const next = { apply: (await sync()).planSha256 };
  const attempts = await Promise.allSettled([sync(undefined, next), sync(undefined, next)]);
  assert.equal(attempts.filter((a) => a.value?.published).length, 1);
  assert.equal(attempts.filter((a) => a.reason?.code === "PEOPLE_SYNC_STALE_PLAN").length, 1);
  assert.deepEqual(await lookup(), [["New"], ["New"]]);
});

test("refuse duplicate membership within an album or a missing stable UUID", async (t) => {
  const { sync, files } = await fixture(t, [[source, source]]);
  await assert.rejects(sync(), /DUPLICATE/);
  await fs.writeFile(files[0], JSON.stringify([{ ...source, uuid: undefined }]));
  await assert.rejects(sync(), /IDENTITY/);
});

test("two UUIDs with a common original stem keep distinct names and an ambiguous alias", async (t) => {
  const second = "B" + id.slice(1);
  await fixture(t, [[source, { ...source, uuid: second, file_basename: "two.jpg" }]]);
  const readLibrary = async () => ({
    librarySha256: "a".repeat(64),
    rows: [
      [id, "same.jpg", ["Alex / A. (tentative)"]],
      [second, "same.jpg", ["Name B"]],
    ],
  });
  const apply = (await syncPeople({ readLibrary })).planSha256;
  await syncPeople({ apply, readLibrary });
  const { data } = await createPeopleIndexService({ cacheDir: null }).resolve([
    "one.jpg",
    "two.jpg",
    "other-same.jpg",
  ]);
  assert.deepEqual(
    data.map((r) => r.people),
    [["Alex / A. (tentative)"], ["Name B"], []],
  );
  assert.equal(data[2].status, "ambiguous");
});

test("CLI rejects invalid approval without using Photos or outputting private strings", async (t) => {
  const { root } = await fixture(t);
  const script = fileURLToPath(new URL("../backend/scripts/sync-people.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [script, "--apply", "private input"], {
    encoding: "utf8",
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.deepEqual(JSON.parse(run.stderr), { code: "PEOPLE_SYNC_INVALID_PLAN" });
  assert.deepEqual(await fs.readdir(root), ["albums"]);
});

test("a non-private or redirected existing overlay is rejected", async (t) => {
  const { root, sync, publish } = await fixture(t);
  await publish(["Name"]);
  const file = path.join(root, ".people-sync", "current.json");
  await fs.chmod(file, 0o644);
  await assert.rejects(sync(), /PERMISSIONS/);
  await fs.rename(file, file + ".old");
  await fs.chmod(file + ".old", 0o600);
  await fs.symlink(file + ".old", file);
  await assert.rejects(sync(), /PERMISSIONS/);
});

test("losing an activated corrections directory cannot silently revert names",async t=>{
  const {root,publish,lookup}=await fixture(t);
  await publish([]);
  await fs.rename(path.join(root,'.people-sync'),path.join(root,'.missing'));
  await assert.rejects(lookup(), /PEOPLE_SYNC_MISSING/);
});

test("an interrupted activation remains held and is never published over an existing marker", async t=>{
  const {root,lookup}=await fixture(t);
  await fs.writeFile(path.join(root,'.people-sync-required'),'',{mode:0o600});
  await assert.rejects(lookup(),/PEOPLE_SYNC_MISSING/);
  await fs.mkdir(path.join(root,'.people-sync'),{mode:0o700});
  await assert.rejects(lookup(),/PEOPLE_SYNC_MISSING/);
});

test("malformed names cannot replace verified tags or seed a synchronization preview", async (t) => {
  const { root, files, sync } = await fixture(t, [[source]]);
  const service = createPeopleIndexService({ cacheDir: path.join(root, "cache") });
  const first = await service.resolve(["one.jpg"]);
  const pin = { refresh: "snapshot", expectedCorpusSha256: first.meta.corpusSha256 };
  const invalid = { code: "PEOPLE_INDEX_INVALID_SOURCE" };
  for (const bad of [
    { persons: "Ada" },
    { persons_full: [{ name: "Ada" }] },
    { face_names: [1] },
    { face_names: ["  "] },
    { faceInfo: { name: "Ada" } },
    { faceInfo: ["Ada"] },
    { faceInfo: [{ name: { text: "Ada" } }] },
  ]) {
    await fs.writeFile(files[0], JSON.stringify([{ ...source, ...bad }]));
    await assert.rejects(service.resolve(["one.jpg"]), invalid);
    await assert.rejects(sync(), invalid);
    assert.deepEqual((await service.resolve(["one.jpg"], pin)).data[0].people, ["Old"]);
  }
});

test("absent tags, unnamed faces, labels and repeated names retain their original meaning", async (t) => {
  const { lookup, files } = await fixture(t, [[{
    ...source,
    persons: [null, "Ada", "Ada"],
    persons_full: ["Bea"],
    face_names: ["Bea"],
    faceInfo: [null, {}, { name: null }, { name: "Cara (tentative)" }],
  }]]);
  const names = ["Ada", "Bea", "Cara (tentative)"];
  assert.deepEqual(await lookup(), [names, names]);
  await fs.writeFile(files[0], JSON.stringify([{ ...source, persons: undefined }]));
  assert.deepEqual(await lookup(), [[], []]);
});

test("an index saved before label validation must be parsed again", async (t) => {
  const { root } = await fixture(t, [[source]]);
  const cacheDir = path.join(root, "cache");
  const file = path.join(cacheDir, "current.json");
  await createPeopleIndexService({ cacheDir }).refresh();
  const old = JSON.parse(await fs.readFile(file));
  old.resolver = "filename-asset-id-v2:" + process.versions.icu + ":" + Intl.Collator().resolvedOptions().locale;
  await fs.writeFile(file, JSON.stringify(old));
  const restored = createPeopleIndexService({ cacheDir });
  await restored.refresh();
  assert.equal(restored.status().lastVerification, "parsed");
});

test("single filename lookups follow reviewed corrections and complete withdrawals after refresh", async (t) => {
  const { publish } = await fixture(t);
  const service = createPeopleIndexService();
  const get = async () => (await service.lookupFilename("one.jpg")).people;
  assert.deepEqual(await get(), ["Old", "Other", "Past"]);
  await publish(["Reviewed"]);
  await service.refresh();
  assert.deepEqual(await get(), ["Reviewed"]);
  await publish([]);
  await service.refresh();
  assert.deepEqual(await get(), []);
});
