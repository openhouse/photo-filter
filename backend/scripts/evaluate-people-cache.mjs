// Standalone synthetic benchmark. Fresh process per phase, no server, library or network.
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";

const total = 170000;
const filename = (i) => `frame-${i}.jpg`;
const row = (i) => ({ filename: filename(i), persons: i % 2 ? ["A"] : [] });
const source = (root) => path.join(root, "albums", "example", "photos.json");
const ms = (n) => Math.round(n * 100) / 100;

async function measure(phase) {
  // Count source opens independently of the service. The payload integrity
  // check reads the cache file and is intentionally a separate disk operation.
  const create = fs.createReadStream;
  let reads = 0;
  fs.createReadStream = (file, ...rest) => {
    if (file === source(process.env.PF_LOCAL_ROOT)) reads++;
    return create(file, ...rest);
  };
  syncBuiltinESMExports();
  const { createPeopleIndexService } = await import("../services/people-index.js");
  const service = createPeopleIndexService();
  const begin = performance.now(),
    cpu = process.cpuUsage();
  const { snapshot } = await service.refresh();
  const setupMs = ms(performance.now() - begin);
  assert.equal(snapshot.entryCount, total);
  assert.equal(service.status().lastVerification, phase);
  assert.equal(reads, 1);
  const pin = { refresh: "snapshot", expectedCorpusSha256: snapshot.corpusSha256 };
  const durations = [];
  for (let offset = 0; offset < total; offset += 500) {
    const rows = Array.from({ length: 500 }, (_, i) => row(i + offset));
    const names = rows.map((r) => r.filename);
    const start = performance.now();
    const { data } = await service.resolve(names, pin);
    durations.push(performance.now() - start);
    assert.equal(data.length, rows.length);
    for (const [i, r] of data.entries()) {
      assert.equal(r.filename, rows[i].filename);
      assert.equal(r.resolvedFilename, rows[i].filename);
      assert.equal(r.status, "exact");
      assert.deepEqual(r.people, rows[i].persons);
    }
  }
  assert.equal(reads, 1);
  assert.equal(durations.length, 340);
  durations.sort((a, b) => a - b);
  const delta = process.cpuUsage(cpu);
  const percentile = (p) => ms(durations[Math.ceil(p * durations.length) - 1]);
  console.log(
    JSON.stringify({
      phase,
      photos: total,
      setupMs,
      lockWaitMs: service.status().lockWaitMs,
      sourceReads: reads,
      pages: durations.length,
      pinnedReads: reads - 1,
      p50PageMs: percentile(0.5),
      p95PageMs: percentile(0.95),
      cpuMs: ms((delta.user + delta.system) / 1000),
      peakRssMiB: ms(process.resourceUsage().maxRSS / 1024),
      corpus: snapshot.corpusSha256,
    }),
  );
}

if (process.argv[2]) {
  assert.equal(process.env.PF_ENV_FILE, "/dev/null");
  assert.equal(path.dirname(process.env.PF_LOCAL_ROOT), path.resolve(tmpdir()));
  assert.match(path.basename(process.env.PF_LOCAL_ROOT), /^pf-cache-fixture-[a-zA-Z0-9]{6}$/);
  assert.equal(process.env.PF_PEOPLE_METADATA_ROOT, process.env.PF_LOCAL_ROOT);
  assert(["disk", "parsed"].includes(process.argv[2]));
  await measure(process.argv[2]);
} else {
  const root = await mkdtemp(path.join(tmpdir(), "pf-cache-fixture-"));
  try {
    await mkdir(path.dirname(source(root)), { recursive: true });
    await writeFile(source(root), JSON.stringify(Array.from({ length: total }, (_, i) => row(i))));
    let corpus;
    for (const phase of ["parsed", "disk"]) {
      const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), phase], {
        env: {
          ...process.env,
          PF_ENV_FILE: "/dev/null",
          PF_LOCAL_ROOT: root,
          PF_PEOPLE_METADATA_ROOT: root,
          PF_PEOPLE_DISK_CACHE: "1",
          PF_EXPORT_ROOT: path.join(root, "exports"),
          PF_LIBRARY_ROOT: path.join(root, "library"),
        },
        encoding: "utf8",
      });
      assert.equal(run.status, 0, run.stderr);
      const output = JSON.parse(run.stdout);
      corpus ??= output.corpus;
      assert.equal(output.corpus, corpus);
      assert.ok(Number.isFinite(output.lockWaitMs));
      console.log(run.stdout.trim());
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
