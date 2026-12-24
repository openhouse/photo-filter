# People by filename API

**Purpose:** Resolve Apple Photos person tags even when the exported image has not landed on disk yet.

## Routes

- `GET /api/people/by-filename/:filename`
- `GET /api/people/by-filename?filename=...`
- `GET /api/photos/by-filename/:filename/persons`
- `POST /api/photos/by-filenames/persons` (up to 500 filenames)
- `GET /api/photos/people-index/status`
- `POST /api/photos/people-index/refresh`

The three single-file routes expect URL-encoded filenames. The server decodes path and query parameters automatically.

## Responses

- **200 OK** – `{ "filename": "20221201...jpg", "people": ["Alice", "Bob"] }`
  - Unknown filenames still return HTTP 200 with `people: []` so downstream callers are not forced to treat missing metadata as an error.
- **400 Bad Request** – `{ "errors": [{ "detail": "Filename is required" }] }`
- **400 Bad Request** – `{ "errors": [{ "detail": "Invalid filename" }] }`
- **500 Internal Server Error** – `{ "errors": [{ "detail": "Internal Server Error" }] }`

All `/api/*` responses are JSON and include `Content-Type: application/json`.

## Notes

- The first GET verifies all active album metadata unless an earlier GET or POST has already done so within 60 seconds. A burst shares that verification. The next GET after expiry waits for one fresh check. The timer runs from successful verification and reads never extend it.
- All three GET routes consult the same verified index as bulk requests. They no longer probe image files. Explicit and generated basenames work even before an image lands on disk. A unique camera-name alias resolves only after an exact lookup misses. Repeated album copies share names. A conflicting known asset ID or an ambiguous alias returns no names.
- People come from `persons`, `persons_full`, `face_names` and `faceInfo[].name`. Scene labels stay out. A reviewed correction replaces the labels for its asset, including an empty list for a withdrawal. The service never reads Apple Photos directly.
- `X-PF-Resolve` is `json` on a first indexed hit, `cache` on a recent repeat, `miss` when unresolved, `invalid` on bad input and `error` on verification failure. A repeat marker covers up to 2,000 successful keys per corpus. It stores no labels. The older `disk` value is retired.
- On HTTP 200 misses, `X-PF-Miss-Reason` is `json`, `ambiguous` or `uninitialized` (no sources before the first successful load). A known record with zero labels is a hit. A missing collection after successful use, invalid source or damaged correction returns a generic 500. A failed check blocks GET answers for one second before another attempt. An explicit refresh can retry immediately.
- The server reports `filenameVerifiedAt` and `filenameCorpusSha256` separately from the bulk edition at `GET /api/photos/people-index/status`. The last successful digest can remain after an error. Inspect `lastRefreshError` as well. Automatic GET verification leaves existing bulk pins intact. An explicit successful verification updates both views.
- The bulk route builds one content-addressed snapshot of every active `photos.json`, then resolves the request without rescanning per filename. Later chunks can use `refresh: "snapshot"` with `expectedCorpusSha256` to pin one revision.
- A matching corpus hash proves that the index matches its `photos.json` inputs. It does not prove those exports match the current Apple Photos library; `sourceFreshness` remains `unknown` until the export layer supplies an upstream revision.
- Use `POST /api/photos/people-index/refresh` with `{ "refresh": "force" }` when a collaborator suspects stale derived data. Refresh is atomic: a failed candidate never replaces the last complete snapshot.
- Set `PF_PEOPLE_METADATA_ROOT` when an isolated worktree or deployment must read the canonical local metadata tree from a different absolute root. Absolute roots do not enter the corpus hash.
- If no active `photos.json` sources are found, refresh returns `503 PEOPLE_INDEX_NO_SOURCES`; it never publishes a valid-looking empty index.
- The old per-filename and per-person TTL and disk-probe settings no longer govern these routes. Use `npm run evals:people-filename` in the repository root for an isolated benchmark.
- Run `./scripts/smoke-people-by-filename.sh "<filename>"` to exercise both path and query variants locally.

## Examples

```bash
FILE='20221201T174242329834Z-IMG_5899.jpg'
ENC="$(printf '%s' "$FILE" | jq -sRr @uri)"

# Path parameter variant
curl -sS -H 'Accept: application/json' \
  "http://localhost:3000/api/people/by-filename/$ENC" | jq .

# Query parameter variant
curl -sS -H 'Accept: application/json' \
  "http://localhost:3000/api/people/by-filename?filename=$ENC" | jq .
```

Expect `{ "filename": "...", "people": [...] }` when the photo exists and `{ "filename": "...", "people": [] }` when it does not.

Bulk example:

```bash
curl -sS -X POST -H 'Content-Type: application/json' \
  -d '{"filenames":["20221201T174242329834Z-IMG_5899.jpg"],"refresh":"verify"}' \
  http://localhost:3000/api/photos/by-filenames/persons | jq .
```
