// Run once per revision, optionally with BENCH_ROOT=/trusted/checkout and
// BENCH_PHOTOS=170000. No existing server, exports, secrets or library required.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { Agent, get } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(import.meta.url);
const callers = 64;
const route = "/api/photos/by-filename/:filename/persons";

if (process.argv[2] === "--serve" && process.send) {
  // Count only source streams. Snapshot files and stat calls are separate.
  const open = fs.createReadStream;
  let opens = 0;
  fs.createReadStream = (file, ...args) => {
    if (file === source(process.env.PF_LOCAL_ROOT)) opens++;
    return open(file, ...args);
  };
  syncBuiltinESMExports();
  process.on("message", () => process.send(opens));
  const { app } = await import(pathToFileURL(path.resolve("backend/app.js")));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.on("disconnect", () => server.close());
  process.send(server.address().port);
} else {
  const count = Number(process.env.BENCH_PHOTOS ?? 10000);
  assert(Number.isSafeInteger(count) && count >= 129 && count <= 1000000);
  const root = await mkdtemp(path.join(tmpdir(), "pf-filename-"));
  const album = path.dirname(source(root));
  const agent = new Agent({ keepAlive: true, maxSockets: callers });
  let child;
  try {
    await mkdir(album, { recursive: true });
    await writeFile(
      source(root),
      JSON.stringify(
        Array.from({ length: count }, (_, i) => ({
          file_basename: filename(i),
          original_filename: `orig${i}.jpg`,
          persons: names(i),
        })),
      ),
    );
    child = fork(script, ["--serve"], {
      cwd: process.env.BENCH_ROOT || path.resolve(path.dirname(script), ".."),
      env: {
        PATH: process.env.PATH,
        HOME: root,
        PF_ENV_FILE: path.join(root, "absent.env"),
        PF_LOCAL_ROOT: root,
        PF_PEOPLE_METADATA_ROOT: root,
        PF_LIBRARY_ROOT: path.join(root, "library"),
        PF_EXPORT_ROOT: path.join(root, "exports"),
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const port = await new Promise((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Server exited with code ${code}`)));
    });
    // Cold lookup hits the final row. Interleave two disjoint sample sets
    // across the full album so no warm request benefits from a repeated key.
    const indices = Array.from({ length: callers * 2 }, (_, i) =>
      Math.floor((i * (count - 1)) / (callers * 2)),
    );
    const coldMs = await lookup(count - 1);
    const coldStreams = await streamsOpened();
    const serial = await measure(
      indices.filter((_, i) => i % 2 === 0),
      false,
    );
    const serialStreams = (await streamsOpened()) - coldStreams;
    const burst = await measure(
      indices.filter((_, i) => i % 2 === 1),
      true,
    );
    const burstStreams = (await streamsOpened()) - coldStreams - serialStreams;
    const sourceStreams = { cold: coldStreams, serial: serialStreams, burst: burstStreams };
    if (!process.env.BENCH_ROOT) {
      assert.deepEqual(sourceStreams, { cold: 1, serial: 0, burst: 0 });
    }
    console.log(
      JSON.stringify(
        {
          node: process.version,
          route,
          photos: count,
          validated: indices.length + 1,
          sourceStreams,
          coldMs: round(coldMs),
          serial,
          burst,
        },
        null,
        2,
      ),
    );

    async function streamsOpened() {
      const reply = once(child, "message");
      child.send("count");
      return (await reply)[0];
    }

    async function lookup(i) {
      const t = performance.now();
      const result = await new Promise((resolve, reject) => {
        get(
          { host: "127.0.0.1", port, agent, path: route.replace(":filename", filename(i)) },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("error", reject);
            res.on("end", () =>
              resolve({ status: res.statusCode, via: res.headers["x-pf-resolve"], body }),
            );
          },
        ).on("error", reject);
      });
      const ms = performance.now() - t;
      assert.equal(result.status, 200);
      assert(result.via && !["invalid", "error", "miss"].includes(result.via));
      assert.deepEqual(JSON.parse(result.body), { filename: filename(i), people: names(i) });
      return ms;
    }

    async function measure(keys, concurrent) {
      const t = performance.now();
      const times = [];
      if (concurrent) times.push(...(await Promise.all(keys.map(lookup))));
      else for (const key of keys) times.push(await lookup(key));
      const elapsed = performance.now() - t;
      times.sort((a, b) => a - b);
      const percentile = (p) => round(times[Math.ceil(times.length * p) - 1]);
      return {
        requests: keys.length,
        callers: concurrent ? keys.length : 1,
        p50Ms: percentile(0.5),
        p95Ms: percentile(0.95),
        elapsedMs: round(elapsed),
        requestsPerSecond: round((1000 * keys.length) / elapsed),
      };
    }
  } finally {
    agent.destroy();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit");
      if (child.connected) child.disconnect();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  }
}

function source(root) {
  return path.join(root, "albums", "synthetic", "images", "photos.json");
}
function filename(i) {
  return `frame-${i}.jpg`;
}
function names(i) {
  return i % 7 === 0 ? [] : [`Synthetic ${i}`];
}
function round(ms) {
  return Number(ms.toFixed(3));
}
