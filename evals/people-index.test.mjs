// RFC 0010 baseline. Exercises the in-memory service. Disk recovery is exercised in the backend service tests.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

process.env.PF_ENV_FILE = "/dev/null";
const { buildPeopleSnapshot, createPeopleIndexService } =
  await import("../backend/services/people-index.js");

function fixture(rows) {
  const input = { rows, reads: 0 };
  input.service = createPeopleIndexService({
    listSources: async () => input.rows === null ? [] : [{
      albumUUID: "synthetic", relativePath: "synthetic/photos.json", absolutePath: "memory",
    }],
    buildSnapshot: sources => buildPeopleSnapshot(sources, {
      openSource() {
        input.reads++;
        return Readable.from([Buffer.from(JSON.stringify(input.rows))]);
      },
    }),
  });
  return input;
}
const pinned = expectedCorpusSha256 => ({ refresh: "snapshot", expectedCorpusSha256 });

test("distinguish exact, alias, empty, missing, ambiguous and invalid", async () => {
  const { service } = fixture([
    { filename: "one.jpg", original_filename: "solo.jpg", persons: ["A", "A"] },
    { filename: "two.jpg", original_filename: "shared.jpg", persons: ["B"] },
    { filename: "three.jpg", original_filename: "shared.jpg", persons: ["C"] },
    { filename: "empty.jpg", persons: [] },
  ]);
  const keys = ["two.jpg", "prefix-solo.jpg", "empty.jpg", "lost.jpg", "p-shared.jpg", "../one.jpg"];
  const { data, meta } = await service.resolve(keys);
  assert.equal(meta.sourceFreshness, "unknown");
  assert.deepEqual(data.map(row => row.filename), keys);
  assert.deepEqual(data.map(row => [row.status, row.resolvedFilename, row.people]), [
    ["exact", "two.jpg", ["B"]], ["alias", "one.jpg", ["A"]], ["exact", "empty.jpg", []],
    ["missing", null, []], ["ambiguous", null, []], ["invalid", null, []],
  ]);
});

test("unavailable index and absent sources cannot masquerade as empty tags", async () => {
  const { service } = fixture(null);
  await assert.rejects(service.resolve(["one.jpg"], pinned("0".repeat(64))),
    { statusCode: 409, code: "PEOPLE_INDEX_UNAVAILABLE" });
  await assert.rejects(service.resolve(["one.jpg"]),
    { statusCode: 503, code: "PEOPLE_INDEX_NO_SOURCES" });
  assert.equal(service.status().loaded, false);
});

test("isolate generations, reject stale pins and retain last good snapshot on failed refresh", async () => {
  const names = ["one.jpg"];
  const f = fixture([{ filename: names[0], persons: ["A"] }]);
  const [old, peer] = await Promise.all([f.service.resolve(names), f.service.resolve(names)]);
  assert.equal(f.reads, 1);
  assert.equal(old.meta.corpusSha256, peer.meta.corpusSha256);
  old.data[0].people.push("client mutation");
  const first = pinned(old.meta.corpusSha256);
  f.rows = [{ filename: names[0], persons: ["B"] }];
  assert.deepEqual((await f.service.resolve(names, first)).data[0].people, ["A"]);
  const fresh = await f.service.resolve(names);
  assert.notEqual(fresh.meta.corpusSha256, first.expectedCorpusSha256);
  await assert.rejects(f.service.resolve(names, first),
    { statusCode: 409, code: "PEOPLE_CORPUS_MISMATCH" });
  f.rows = null;
  await assert.rejects(f.service.resolve(names), { code: "PEOPLE_INDEX_NO_SOURCES" });
  const latest = await f.service.resolve(names, pinned(fresh.meta.corpusSha256));
  assert.deepEqual(latest.data[0].people, ["B"]);
  assert.deepEqual(peer.data[0].people, ["A"]);
});

test("170,000 distinct exports in 340 pinned groups with no warm source reads", async () => {
  const rows = Array.from({ length: 170000 }, (_, i) => ({
    filename: `frame-${i}.jpg`, persons: i % 2 ? ["A"] : [],
  }));
  const f = fixture(rows);
  const { snapshot } = await f.service.refresh();
  assert.equal(snapshot.entryCount, rows.length);
  const pin = pinned(snapshot.corpusSha256);
  for (let offset = 0; offset < rows.length; offset += 500) {
    const names = rows.slice(offset, offset + 500).map(row => row.filename);
    const { data, meta } = await f.service.resolve(names, pin);
    assert.equal(meta.corpusSha256, snapshot.corpusSha256);
    assert.deepEqual(data.map(row => row.filename), names);
    assert.ok(data.every(row => row.status === "exact"));
    assert.deepEqual(data.map(row => row.people), rows.slice(offset, offset + 500).map(row => row.persons));
  }
  assert.equal(f.reads, 1);
});

test("the published page matches the Photo Select contract fixture", async () => {
  const { readFile } = await import("node:fs/promises");
  const { source, request, response } = JSON.parse(await readFile(new URL("./people-page.json", import.meta.url)));
  const { service } = fixture(source);
  assert.deepEqual(await service.resolve(request.filenames, request), response);
});

test("the wiki connects the RFC, consumer, checks and evidence to the index", async () => {
  const { readFile } = await import("node:fs/promises");
  const root = new URL("../", import.meta.url);
  const g = JSON.parse(await readFile(new URL("wiki/graph.json", root)));
  const nodes = new Map(g.nodes.map(n => [n.id, n]));
  assert.equal(nodes.size, g.nodes.length);
  const reachable = new Set([g.rootId]);
  for (const id of reachable) {
    const source = nodes.get(id);
    if (source.path) {
      const doc = await readFile(new URL(source.path, root), "utf8");
      assert.ok(doc.includes("id: " + id + "\n"));
    }
    for (const e of g.edges.filter(edge => edge.from === id)) {
      const target = nodes.get(e.to);
      assert.ok(target);
      if (target.path) {
        assert.equal(new URL(e.href, new URL(source.path, root)).href, new URL(target.path, root).href);
      } else {
        assert.equal(e.href, target.url);
        const prefix = "https://github.com/openhouse/photo-filter/blob/dev/people-index-recovery/";
        if (e.href.startsWith(prefix)) await readFile(new URL(e.href.slice(prefix.length), root));
      }
      reachable.add(e.to);
    }
  }
  assert.deepEqual(reachable, new Set(nodes.keys()));
  for (const suffix of ["spec","guide","eval","example","companion"])
    assert.ok(reachable.has("source.people-index-" + suffix));
});
