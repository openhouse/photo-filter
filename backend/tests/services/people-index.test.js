import { spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import {
  buildPeopleSnapshot,
  createPeopleIndexService,
  lookupPeopleInSnapshot,
} from "../../services/people-index.js";
import { resolvePhotoBasename } from "../../controllers/api/filename-controller.js";

async function writeSource(root, relativePath, photos) {
  const absolutePath = path.join(root, relativePath);
  await fs.ensureDir(path.dirname(absolutePath));
  await fs.writeJson(absolutePath, photos, { spaces: 2 });
  return {
    albumUUID: relativePath.split(path.sep)[1] ?? "library",
    relativePath: relativePath.split(path.sep).join("/"),
    absolutePath,
  };
}

describe("content-addressed people index", () => {
  let root;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "pf-people-index-"));
  });

  afterEach(async () => {
    await fs.remove(root);
  });

  it("prefers timestamped semantic identity over a generic metadata filename", () => {
    expect(
      resolvePhotoBasename({
        filename: "DSCF1000.RAF",
        original_filename: "DSCF1000.RAF",
        date: "2026-05-19T23:55:19.000000Z",
      }),
    ).toMatchObject({
      filename: "20260519T235519000000Z-DSCF1000.jpg",
    });
  });

  it("fails loudly instead of publishing a valid-looking empty snapshot", async () => {
    const service = createPeopleIndexService({ listSources: async () => [] });

    await expect(service.resolve(["photo.jpg"])).rejects.toMatchObject({
      code: "PEOPLE_INDEX_NO_SOURCES",
      statusCode: 503,
    });
  });

  it("hashes source paths and exact bytes deterministically", async () => {
    const a = await writeSource(root, "albums/a/photos.json", [
      {
        file_basename: "20260101T000000000000Z-A.jpg",
        original_filename: "A.jpg",
        persons: ["Alice"],
      },
    ]);
    const b = await writeSource(root, "albums/b/photos.json", [
      {
        file_basename: "20260101T000001000000Z-B.jpg",
        original_filename: "B.jpg",
        persons: ["Bob"],
      },
    ]);

    const first = await buildPeopleSnapshot([b, a]);
    const reordered = await buildPeopleSnapshot([a, b]);
    expect(reordered.corpusSha256).toBe(first.corpusSha256);

    await fs.appendFile(a.absolutePath, "\n");
    const byteChanged = await buildPeopleSnapshot([a, b]);
    expect(byteChanged.corpusSha256).not.toBe(first.corpusSha256);

    const renamed = {
      ...b,
      relativePath: "albums/c/photos.json",
    };
    const pathChanged = await buildPeopleSnapshot([a, renamed]);
    expect(pathChanged.corpusSha256).not.toBe(byteChanged.corpusSha256);
  });

  it("opens each source once for a 500-filename lookup", async () => {
    const photos = Array.from({ length: 500 }, (_, index) => ({
      file_basename: `20260101T000000${String(index).padStart(6, "0")}Z-P${index}.jpg`,
      original_filename: `P${index}.jpg`,
      persons: [`Person ${index}`],
    }));
    const source = await writeSource(root, "albums/a/photos.json", photos);
    let opens = 0;
    const snapshot = await buildPeopleSnapshot([source], {
      openSource(absolutePath) {
        opens += 1;
        return createReadStream(absolutePath);
      },
    });

    const results = photos.map((photo) =>
      lookupPeopleInSnapshot(snapshot, photo.file_basename),
    );
    expect(opens).toBe(1);
    expect(results).toHaveLength(500);
    expect(results.every((result) => result.status === "exact")).toBe(true);
    expect(results[499].people).toEqual(["Person 499"]);
  });

  it("prefers exact exported names and resolves only unique semantic aliases", async () => {
    const source = await writeSource(root, "albums/a/photos.json", [
      {
        file_basename: "20260101T000000000000Z-PORTRAIT.jpg",
        original_filename: "PORTRAIT.jpg",
        persons: ["Alice", "Alice"],
      },
      {
        file_basename: "20260102T000000000000Z-PORTRAIT.jpg",
        original_filename: "PORTRAIT.jpg",
        persons: ["Bob"],
      },
      {
        file_basename: "20260103T000000000000Z-UNIQUE.jpg",
        original_filename: "UNIQUE.jpg",
        face_names: ["Carol"],
      },
    ]);
    const snapshot = await buildPeopleSnapshot([source]);

    expect(
      lookupPeopleInSnapshot(
        snapshot,
        "20260101T000000000000Z-PORTRAIT.jpg",
      ),
    ).toMatchObject({ status: "exact", people: ["Alice"] });
    expect(
      lookupPeopleInSnapshot(snapshot, "20990101T000000000000Z-UNIQUE.jpg"),
    ).toMatchObject({
      status: "alias",
      resolvedFilename: "20260103T000000000000Z-UNIQUE.jpg",
      people: ["Carol"],
    });
    expect(
      lookupPeopleInSnapshot(snapshot, "20990101T000000000000Z-PORTRAIT.jpg"),
    ).toMatchObject({ status: "ambiguous", people: [] });
    expect(lookupPeopleInSnapshot(snapshot, "../bad.jpg")).toMatchObject({
      status: "invalid",
      people: [],
    });
  });

  it("keeps the previous complete snapshot when a refresh fails", async () => {
    const source = await writeSource(root, "albums/a/photos.json", [
      {
        file_basename: "20260101T000000000000Z-A.jpg",
        original_filename: "A.jpg",
        persons: ["Alice"],
      },
    ]);
    const service = createPeopleIndexService({
      listSources: async () => [source],
    });

    const initial = await service.resolve(
      ["20260101T000000000000Z-A.jpg"],
      { refresh: "verify" },
    );
    await fs.writeFile(source.absolutePath, "not json", "utf8");

    await expect(service.refresh({ mode: "force" })).rejects.toMatchObject({ code: "PEOPLE_INDEX_INVALID_SOURCE" });
    expect(service.status().corpusSha256).toBe(initial.meta.corpusSha256);
    expect(service.status().lastRefreshError).toBeTruthy();
  });

  it("coalesces concurrent refreshes and rejects unknown refresh modes", async () => {
    const source = await writeSource(root, "albums/a/photos.json", []);
    let builds = 0;
    const service = createPeopleIndexService({
      listSources: async () => [source],
      async buildSnapshot(sources) {
        builds += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return buildPeopleSnapshot(sources);
      },
    });

    await Promise.all([
      service.refresh({ mode: "verify" }),
      service.refresh({ mode: "verify" }),
    ]);
    expect(builds).toBe(1);
    await expect(
      service.resolve([], { refresh: "unexpected" }),
    ).rejects.toMatchObject({ code: "INVALID_REFRESH_MODE" });
  });

  it("deduplicates album memberships by semantic photo identity", async () => {
    const repeatedPhoto = {
      original_filename: "DSCF1000.RAF",
      date: "2026-05-19T23:55:19.000000Z",
      persons: ["Alice"],
    };
    const a = await writeSource(root, "albums/a/photos.json", [repeatedPhoto]);
    const b = await writeSource(root, "albums/b/photos.json", [
      { ...repeatedPhoto, persons: ["Bob"] },
    ]);
    const snapshot = await buildPeopleSnapshot([a, b]);

    expect(
      lookupPeopleInSnapshot(
        snapshot,
        "20260519T235519000000Z-DSCF1000.jpg",
      ),
    ).toMatchObject({ status: "exact", people: ["Alice", "Bob"] });
    expect(
      lookupPeopleInSnapshot(
        snapshot,
        "20990101T000000000000Z-DSCF1000.jpg",
      ),
    ).toMatchObject({ status: "alias", people: ["Alice", "Bob"] });

    const c = await writeSource(root, "albums/c/photos.json", [
      {
        ...repeatedPhoto,
        date: "2026-05-20T23:55:19.000000Z",
        persons: ["Bob"],
      },
    ]);
    const withDifferentPhoto = await buildPeopleSnapshot([a, b, c]);
    expect(
      lookupPeopleInSnapshot(
        withDifferentPhoto,
        "20990101T000000000000Z-DSCF1000.jpg",
      ),
    ).toMatchObject({ status: "ambiguous", people: [] });
  });
});

describe("private durable generation", () => {
  let root, source, cacheDir, builds, options;
  const file = "20260101T000000000000Z-test.jpg";
  const row = (name) => ({ file_basename: file, original_filename: "test.jpg", persons: [name] });
  const current = () => fs.readJson(path.join(cacheDir, "current.json"));
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "pf-durable-"));
    cacheDir = path.join(root, "cache");
    source = await writeSource(root, "albums/private/photos.json", [row("A")]);
    builds = 0;
    options = {
      cacheDir,
      listSources: async () => [source],
      async buildSnapshot(sources) {
        builds++;
        return buildPeopleSnapshot(sources);
      },
    };
  });

  afterEach(async () => fs.remove(root));

  it("reuses a verified resident generation but still checks payload and source bytes", async () => {
    const { verifyPeopleGeneration } = await import("../../services/people-cache.js");
    const { snapshot } = await createPeopleIndexService(options).refresh();
    const verify = () =>
      verifyPeopleGeneration({
        ...options,
        dir: cacheDir,
        schemaVersion: snapshot.schemaVersion,
        resident: snapshot,
      });
    expect((await verify()).snapshot).toBe(snapshot);
    await fs.writeFile(path.join(cacheDir, (await current()).file), "bad");
    expect((await verify()).reused).toBe(false);
    await fs.writeJson(source.absolutePath, [row("B")]);
    expect(lookupPeopleInSnapshot((await verify()).snapshot, file).people).toEqual(["B"]);
    expect(builds).toBe(3);
  });

  it("recovers the exact result from private storage and skips parsing, even after a competing publication", async () => {
    const names = [file, "20990101T000000000000Z-test.jpg", "missing", "../bad"];
    const [first, second] = await Promise.all(
      [1, 2].map(() => createPeopleIndexService(options).resolve(names)),
    );
    const run = createPeopleIndexService(options);
    const restarted = await run.resolve(names);
    expect(restarted.data).toEqual(first.data);
    expect(restarted.data).toEqual(second.data);
    expect(restarted.meta.indexStatus).toBe("verified");
    expect(run.status()).toMatchObject({
      storage: "disk",
      lastVerification: "disk",
      verifiedAt: expect.any(String),
    });
    expect(builds).toBe(1);
    expect((await fs.stat(cacheDir)).mode & 0o777).toBe(0o700);
    for (const name of await fs.readdir(cacheDir)) {
      expect((await fs.stat(path.join(cacheDir, name))).mode & 0o077).toBe(0);
    }
    expect(JSON.stringify(run.status())).not.toContain("private");
    await run.refresh({ mode: "force" });
    expect(builds).toBe(2);
  });

  it("rehashes source bytes after a same-size edit, rejects missing sources and never trusts an old generation alone", async () => {
    const run = createPeopleIndexService(options);
    const first = await run.resolve([file]);
    const before = await fs.stat(source.absolutePath);
    await fs.writeJson(source.absolutePath, [row("B")], { spaces: 2 });
    await fs.utimes(source.absolutePath, before.atime, before.mtime);
    const second = await createPeopleIndexService(options).resolve([file]);
    expect(second.meta.corpusSha256).not.toEqual(first.meta.corpusSha256);
    expect(second.data[0].people).toEqual(["B"]);
    await fs.unlink(source.absolutePath);
    await expect(run.refresh()).rejects.toThrow();
    expect(run.status().lastRefreshError.code).toBeTruthy();
    expect(JSON.stringify(run.status())).not.toContain(root);
    expect(
      (await run.resolve([file], { refresh: "snapshot", expectedCorpusSha256: first.meta.corpusSha256 }))
        .data,
    ).toEqual(first.data);
    await expect(
      createPeopleIndexService({ ...options, listSources: async () => [] }).refresh(),
    ).rejects.toMatchObject({ code: "PEOPLE_INDEX_NO_SOURCES" });
  });

  it("rebuilds after tampering with the payload or manifest and ignores unpublished files", async () => {
    await createPeopleIndexService(options).refresh();
    const meta = await current();
    await fs.writeFile(path.join(cacheDir, "abandoned.tmp"), "bad");
    await createPeopleIndexService(options).refresh();
    expect(builds).toBe(1);
    await fs.writeFile(path.join(cacheDir, meta.file), "corrupt");
    expect((await createPeopleIndexService(options).resolve([file])).data[0].people).toEqual(["A"]);
    expect(builds).toBe(2);
    await fs.writeJson(path.join(cacheDir, "current.json"), { ...(await current()), entryCount: 0 });
    await createPeopleIndexService(options).refresh();
    expect(builds).toBe(3);
  });

  it("serializes a forced parse behind a verify and still serves old readers", async () => {
    const run = createPeopleIndexService(options);
    const { snapshot } = await run.refresh();
    const verify = run.refresh();
    const forced = run.refresh({ mode: "force" });
    const peer = run.refresh({ mode: "force" });
    expect(run.status().refreshing).toBe(true);
    const pinned = await run.resolve([file], {
      refresh: "snapshot",
      expectedCorpusSha256: snapshot.corpusSha256,
    });
    expect(pinned.data[0].people).toEqual(["A"]);
    expect((await verify).indexStatus).toBe("verified");
    expect((await forced).indexStatus).toBe("forced");
    expect((await peer).indexStatus).toBe("forced");
    expect(builds).toBe(2);
    expect(run.status().refreshing).toBe(false);
  });

  it("retries source drift before promoting and preserves the last publication after a malformed refresh", async () => {
    const run = createPeopleIndexService({
      ...options,
      async buildSnapshot(sources) {
        const result = await options.buildSnapshot(sources);
        if (builds === 1) await fs.writeJson(source.absolutePath, [row("B")]);
        return result;
      },
    });
    expect((await run.resolve([file])).data[0].people).toEqual(["B"]);
    const committed = await current();
    await fs.writeFile(source.absolutePath, "broken json");
    await expect(run.refresh()).rejects.toThrow();
    expect(await current()).toEqual(committed);
    expect(run.status().corpusSha256).toBe(committed.corpusSha256);
  });

  it("rejects a symlink cache and supports explicit memory fallback", async () => {
    await fs.symlink(root, cacheDir);
    await expect(createPeopleIndexService(options).refresh()).rejects.toThrow();
    const run = createPeopleIndexService({ ...options, cacheDir: null });
    await run.refresh();
    expect(run.status().storage).toBe("memory");
    expect(await fs.pathExists(path.join(root, "current.json"))).toBe(false);
  });

  it("recovers on either side of the pointer switch after abrupt writer termination", async () => {
    const first = await createPeopleIndexService(options).refresh();
    const old = first.snapshot.corpusSha256;
    await fs.writeJson(source.absolutePath, [row("B")]);
    for (const cutoff of ["before", "after"]) {
      const code = `
        const {createPeopleIndexService} = await import(process.argv[1]);
        const {cacheDir, source, cutoff} = JSON.parse(process.argv[2]);
        let reads = 0;
        const service = createPeopleIndexService({
          cacheDir,
          listSources: async () => {
            if (++reads === 2 && cutoff==="before") process.exit(70);
            return [source];
          }
        });
        await service.refresh({mode:"force"});
        process.exit(71);
      `;
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          code,
          new URL("../../services/people-index.js", import.meta.url).href,
          JSON.stringify({ source, cacheDir, cutoff }),
        ],
        { env: { ...process.env, PF_ENV_FILE: "/dev/null" }, timeout: 3000 },
      );
      expect(child.status).toBe(cutoff === "before" ? 70 : 71);
      if (cutoff === "before") expect((await current()).corpusSha256).toBe(old);
      else expect((await current()).corpusSha256).not.toBe(old);
    }
    const fresh = await createPeopleIndexService(options).resolve([file]);
    expect(fresh.data[0].people).toEqual(["B"]);
    expect(fresh.meta.indexStatus).toBe("verified");
    expect(builds).toBe(1);
  });

  it("protects records from a mutating reader on disk reuse and rejects malformed rows", async () => {
    await createPeopleIndexService(options).refresh();
    const run = createPeopleIndexService(options);
    const { snapshot } = await run.refresh();
    const alias = "20990101T000000000000Z-test.jpg";
    snapshot.aliases.get("test").clear();
    expect(lookupPeopleInSnapshot(snapshot, alias).people).toEqual(["A"]);
    expect(() => snapshot.exact.clear()).toThrow();
    await fs.writeJson(source.absolutePath, [null]);
    await expect(run.refresh()).rejects.toMatchObject({ code: "PEOPLE_INDEX_INVALID_SOURCE" });
    await fs.unlink(source.absolutePath);
    await expect(buildPeopleSnapshot([source])).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("holds semantic and exact collisions only when distinct known UUIDs contradict membership", async () => {
    const a = "A1234567-1234-1234-1234-1234567890AB";
    const b = "B1234567-1234-1234-1234-1234567890AB";
    const alias = "20990101T000000000000Z-test.jpg";
    const rows = [{ ...row("A"), uuid: a }, { ...row("B"), uuid: a.toLowerCase() }, { ...row("C") }];
    await fs.writeJson(source.absolutePath, rows);
    const names = [file, alias];
    const ok = await createPeopleIndexService(options).resolve(names);
    expect(ok.data.map((r) => r.people)).toEqual([
      ["A", "B", "C"],
      ["A", "B", "C"],
    ]);
    await fs.writeJson(source.absolutePath, [...rows, { ...row("D"), uuid: b }]);
    const held = await createPeopleIndexService(options).resolve(names);
    expect(held.data).toEqual(
      names.map((filename) => ({
        filename,
        status: "ambiguous",
        people: [],
        resolvedFilename: null,
      })),
    );
    expect((await createPeopleIndexService(options).resolve(names)).data).toEqual(held.data);
    // Distinct asset identities can also share a timestamp/name even when
    // their physical exported filenames differ.
    const date = "2026-01-01T00:00:00.000000Z";
    await fs.writeJson(source.absolutePath, [
      { ...row("A"), file_basename: "first.jpg", uuid: a, date },
      { ...row("B"), file_basename: "second.jpg", uuid: b, date },
    ]);
    const conflict = await createPeopleIndexService(options).resolve([
      ...names,
      "first.jpg",
      "second.jpg",
    ]);
    expect(conflict.data.every((r) => r.status === "ambiguous" && r.people.length === 0)).toBe(true);
    await fs.writeJson(source.absolutePath, [
      { ...row("A"), uuid: a, date },
      { ...row("B"), uuid: b, date: "2026-01-02T00:00:00.000000Z" },
    ]);
    expect((await createPeopleIndexService(options).resolve([file])).data[0].status).toBe("ambiguous");
  });
});
