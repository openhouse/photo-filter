import { jest } from "@jest/globals";
import httpMocks from "node-mocks-http";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { formatPreciseTimestamp } from "../../../utils/helpers.js";
import { createFilenameController } from "../../../controllers/api/filename-controller.js";
import { createPeopleIndexService } from "../../../services/people-index.js";

describe("getPeopleByFilename", () => {
  const date = "2025-05-30T23:35:13.160Z";
  const exported = formatPreciseTimestamp(date) + "-_DSF7004.jpg";
  const photo = {
    date,
    original_filename: "_DSF7004.jpg",
    persons: ["Bob", "Alice"],
  };
  let root, source, index, listSources, handle;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "pf-filename-controller-"));
    source = path.join(root, "photos.json");
    await fs.writeJson(source, [photo]);
    listSources = jest.fn(async () => [
      {
        albumUUID: "album1",
        absolutePath: source,
        relativePath: "photos.json",
      },
    ]);
    index = createPeopleIndexService({ listSources });
    handle = createFilenameController(index);
  });

  afterEach(async () => fs.remove(root));

  async function lookup(filename, query = false) {
    const req = httpMocks.createRequest({
      [query ? "query" : "params"]: { filename },
    });
    const res = httpMocks.createResponse();
    await handle(req, res);
    return {
      status: res.statusCode,
      body: res._getJSONData(),
      resolve: res.getHeader("X-PF-Resolve"),
      reason: res.getHeader("X-PF-Miss-Reason"),
    };
  }

  it("shares one pass for query, path, absent images and unseen misses", async () => {
    const first = await lookup(exported, true);
    expect(first).toMatchObject({
      status: 200,
      resolve: "json",
      body: { filename: exported, people: ["Alice", "Bob"] },
    });
    await fs.remove(source);
    expect(await lookup(exported)).toMatchObject({
      resolve: "cache",
      body: first.body,
    });
    expect(await lookup("missing.jpg")).toEqual({
      status: 200,
      resolve: "miss",
      reason: "json",
      body: { filename: "missing.jpg", people: [] },
    });
    expect(listSources).toHaveBeenCalledTimes(1);
  });

  it("honors explicit basenames and refuses ambiguous camera aliases", async () => {
    const filename = "different.jpg";
    await fs.writeJson(source, [
      { ...photo, file_basename: filename },
      { ...photo, date: "2024-01-01T00:00:00.000Z", persons: ["Other"] },
    ]);
    expect((await lookup(filename)).body).toEqual({
      filename,
      people: ["Alice", "Bob"],
    });
    expect((await lookup(exported)).body.people).toEqual(["Alice", "Bob"]);
    expect(await lookup("other-_DSF7004.jpg")).toMatchObject({
      status: 200,
      resolve: "miss",
      reason: "ambiguous",
      body: { people: [] },
    });
  });

  it("drops old positive and negative answers when a new edition is verified", async () => {
    expect((await lookup(exported)).body.people).toEqual(["Alice", "Bob"]);
    expect((await lookup("new.jpg")).resolve).toBe("miss");
    await fs.writeJson(source, [
      { ...photo, persons: [] },
      { file_basename: "new.jpg", persons: ["New"] },
    ]);
    await index.refresh();
    expect(await lookup(exported)).toMatchObject({
      resolve: "json",
      body: { people: [] },
    });
    expect((await lookup("new.jpg")).body.people).toEqual(["New"]);
    expect(listSources).toHaveBeenCalledTimes(2);
  });

  it("distinguishes an uninitialized collection from malformed exports", async () => {
    listSources.mockResolvedValueOnce([]);
    expect(await lookup(exported)).toMatchObject({
      status: 200,
      resolve: "miss",
      reason: "uninitialized",
      body: { people: [] },
    });
    await fs.writeFile(source, "[");
    await expect(index.refresh()).rejects.toThrow();
    expect(await lookup(exported)).toMatchObject({
      status: 500,
      resolve: "error",
      body: { errors: [{ detail: "Internal Server Error" }] },
    });
  });

  it("does not silently empty names when a previously available source disappears", async () => {
    expect((await lookup(exported)).status).toBe(200);
    listSources.mockResolvedValue([]);
    await expect(index.refresh()).rejects.toThrow();
    expect(await lookup(exported)).toMatchObject({
      status: 500,
      resolve: "error",
    });
  });

  it("rejects unsafe or empty filenames before opening metadata", async () => {
    for (const input of ["../evil.jpg", "a\\b.jpg", "bad\x00name", ""]) {
      expect(await lookup(input)).toMatchObject({
        status: 400,
        resolve: "invalid",
      });
    }
    expect(listSources).not.toHaveBeenCalled();
  });
});
