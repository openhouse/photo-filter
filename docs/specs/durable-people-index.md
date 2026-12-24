# Durable people index acceptance criteria

The [bulk service](../../backend/services/people-index.js) implements [RFC 0010](../../rfcs/0010-durable-people-index.md). A new selection reads the active exports and any [reviewed name corrections](people-refresh.md). Offline tests use synthetic inputs. Live-library acceptance remains open.

## PF1 · Source identity and publication

1. Keep [RFC 0008](../../rfcs/0008-content-addressed-people-index.md) source precedence, normalization, ordered paths and byte digests. Fail on unreadable or malformed sources. Recheck the manifest and file identity, size and change times after the build. Retry detected drift up to three total attempts. Never publish mixed generations.
2. Use `PF_LOCAL_ROOT/.people-index-v1` outside exports, Git and watched trees. The HTTP schema remains v1. Internal cache format v2 binds a resolver revision, locale, schema, payload size and SHA-256, corpus digest, counts and generation time. Reject unsafe permissions. Keep directories and files owner-only.
3. Recheck all source bytes before reuse even if timestamps match. A valid disk image cannot establish availability of the sources. Rebuild a corrupt payload. Force must parse even when a verification is running. Serialize writers with an OS file lock and coalesce equivalent work.
4. The [disk writer](../../backend/services/people-cache.js) flushes and verifies the new payload and temporary manifest in the same directory, renames the manifest to `current.json` and syncs the parent. Ignore incomplete generations. Readers retain a private immutable view. On failure preserve earlier verified answers for pinned reads.
5. Include the correction file in the digest and source count when active. Refuse stale or corrupt corrections. The [refresh operation](../../rfcs/0011-people-refresh.md) supplies corrections for both bulk and single-filename lookups. `PF_PEOPLE_DISK_CACHE=0` selects in-memory operation while retaining the correction policy.
6. Resolver v3 reparses earlier disk generations. When present, `persons`, `persons_full` and `face_names` must be arrays of nonblank strings or null placeholders. The optional `faceInfo` array accepts nulls and face records with optional names under the same rule. Reject malformed labels with `PEOPLE_INDEX_INVALID_SOURCE` before bulk publication or preparation of a name update. Preserve the last valid pinned page.

## PF2 · Wire agreement

Preserve the [v1 example](../../evals/people-page.json) and existing routes. The bulk service uses the existing ambiguity status for distinct known asset UUIDs on the same exported or generated lookup key. Distinguish affected corpora from older unguarded answers in the digest. Keep repeated memberships for the same asset and legacy observations lacking contradictory IDs.

| Request or outcome | Required response |
| --- | --- |
| POST `/api/photos/by-filenames/persons` | Ordered `filenames`, at most 500. Above that return 400. No silent truncation. |
| First page | `refresh=verify` or explicit `force`. Return `meta.schemaVersion`, `corpusSha256`, counts, `indexStatus` and `sourceFreshness`. |
| Subsequent page | `refresh=snapshot` and pinned `expectedCorpusSha256`. No source scan. Absent index or changed digest returns 409 with `PEOPLE_INDEX_UNAVAILABLE` or `PEOPLE_CORPUS_MISMATCH`. |
| Per-name result | Echo the normalized filename. Give `resolvedFilename` and a deterministic union for an exact key or unique filename alias. Exact wins. A reviewed correction replaces previous names for the matching asset. |
| Unresolved | Status `missing`, `ambiguous` or `invalid`, null resolution and empty array. An empty array alone proves nothing. |
| Failure | No active sources returns 503 `PEOPLE_INDEX_NO_SOURCES`. Fail verification on read errors. Keep last good pinned reads isolated from failures. |

GET `/api/photos/people-index/status` reports `storage`, `refreshing`, `verifiedAt`, `lastVerification` (disk or parsed), `lockWaitMs`, generation time, schema, digest, counts and the last error code and time. Keep paths and names out of diagnostics. `sourceFreshness` stays `unknown` even after a supervised metadata read.

## PF3 · Release gates

Run the [operator checks](../../skills/verify-people-index/SKILL.md). Exercise abrupt termination before and after publication, concurrent readers, same-size edits with restored timestamps, corruption, missing sources, prior pins, stale corrections and legacy HTTP clients. Require no mixed page and no promotion of partial work.

Run `npm run evals:people-performance`. In two fresh processes require the same 170,000 synthetic answers, one source read each and 340 pages without further source reads. Compare setup time, warm page latency, process CPU, peak memory and writer lock wait separately. [Recorded timings](../../wiki/people-index.md) establish a service baseline. Measure production decisions per hour independently.

A malformed JSON document must return `PEOPLE_INDEX_INVALID_SOURCE`. The consumer can then stop for operator review. A valid prior edition remains usable by pinned readers. Check a malformed record and a syntax error separately.

## PF4 · Single filename lookups

All three [GET routes](../../backend/docs/people-by-filename.md) use one [controller](../../backend/controllers/api/filename-controller.js). They return only the normalized filename and people. Reject malformed input before I/O. Use PF2 exact and unique alias rules, with explicit ambiguity and uninitialized headers on empty misses. Reviewed corrections and withdrawals now apply here too. Replies are private and carry `no-store`.

1. A cold burst of 64 different names shares a single verification. New hits, repeats, unknown names and ambiguous camera names must avoid per-filename disk access, per-album locks and copies of large alias groups.
2. Wait for any in-flight verification. Otherwise reuse the most recently verified view for 60 seconds by monotonic clock. After expiry, verify at the next GET. Check payload and source bytes even when a resident generation avoids deserialization. Concurrent POST verification can join. Force must still parse.
3. The latest GET edition and the active bulk pin may differ. A timed GET must never evict a pin. A successful explicit refresh updates both views and resets earlier positive and negative answers. Report the last verified filename digest and timestamp separately in status.
4. Reject a failed refresh with a generic 500 for GET. Reuse that error for one second to bound work. Permit explicit verification immediately. Before the first successful load only, no active sources yields the historical 200 uninitialized miss. No silent use of earlier names on error.
5. Run the [HTTP benchmark](../../evals/people-filename-performance.mjs) at 10,000 and 170,000 synthetic records. Verify every response and exactly one cold metadata stream followed by zero warm streams. Record first request, serial and concurrent p95 separately. Recheck in the deployment environment before estimating production gains.
