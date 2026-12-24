import { normalizeLookupFilename } from "../../utils/people-filename.js";
import { peopleIndex } from "./people-index-controller.js";

// Existing importers can still use the filename helpers from this module.
export * from "../../utils/people-filename.js";

function miss(res, filename, reason) {
  res.set("X-PF-Resolve", "miss");
  res.set("X-PF-Miss-Reason", reason);
  return res.json({ filename, people: [] });
}

export function createFilenameController(index) {
  // Only track repeated hits for the legacy diagnostic header. The index
  // owns all data, including misses. Never cache a second copy of the names.
  const seen = new Set();
  let corpus;
  return async function getPeopleByFilename(req, res) {
    res.set("Cache-Control", "private, no-store");
    const raw = req.params?.filename ?? req.query?.filename ?? "";
    const { filename, lookupKey, error } =
      typeof raw === "string" ? normalizeLookupFilename(raw) : { error: "invalid" };
    if (error) {
      res.set("X-PF-Resolve", "invalid");
      const detail =
        error === "missing" ? "Filename is required" : "Invalid filename";
      return res.status(400).json({ errors: [{ detail }] });
    }

    try {
      const answer = await index.lookupFilename(filename);
      if (corpus !== answer.corpusSha256) {
        corpus = answer.corpusSha256;
        seen.clear();
      }
      if (answer.status === "missing") return miss(res, filename, "json");
      if (answer.status === "ambiguous")
        return miss(res, filename, "ambiguous");
      res.set("X-PF-Resolve", seen.has(lookupKey) ? "cache" : "json");
      seen.add(lookupKey);
      if (seen.size > 2000) seen.delete(seen.values().next().value);
      return res.json({ filename, people: answer.people });
    } catch (failure) {
      if (
        failure.code === "PEOPLE_INDEX_NO_SOURCES" &&
        !index.status().filenameCorpusSha256
      ) {
        return miss(res, filename, "uninitialized");
      }
      res.set("X-PF-Resolve", "error");
      return res
        .status(500)
        .json({ errors: [{ detail: "Internal Server Error" }] });
    }
  };
}

export const getPeopleByFilename = createFilenameController(peopleIndex);
