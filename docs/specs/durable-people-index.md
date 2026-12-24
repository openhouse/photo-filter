# Durable people index acceptance criteria

Draft for [RFC 0010](../../rfcs/0010-durable-people-index.md). The current [service](../../backend/services/people-index.js) publishes in memory. The durable behavior below is proposed.

## PF1 · Source identity and publication

1. Keep [RFC 0008](../../rfcs/0008-content-addressed-people-index.md) source precedence, normalization, ordered paths and byte digests. Reject an unreadable or malformed active source. Recheck the manifest and source stability across the build. Retry a changing export without publishing a mixture.
2. Use a versioned private cache directory outside exports, Git and watched trees. Bind the corpus hash, resolver version, schema, payload length, payload digest, counts and build time. Use a new format prefix and a schema bump for incompatible matching changes. Restrict directory and file access to the owner. Never put names, paths or contact details in metrics.
3. On verification, hash all active bytes even if timestamps match. Reuse an intact disk image only if the complete binding agrees. Rebuild on corruption. A forced refresh must parse the sources even during a concurrent verify. Serialize writers and coalesce equivalent work.
4. Flush and validate a same-volume temporary generation. Atomically publish its manifest pointer and sync the parent. On a crash, ignore incomplete candidates. Pin an immutable view for each reader and retain the last valid generation until readers release it. Never promote a failed refresh. A disk image alone cannot prove current source availability.

## PF2 · Wire agreement

Keep the v1 [page example](../../evals/people-page.json) and the existing routes. Resolver changes that alter answers require a new schema. Expose build state, verification time, schema, digest, counts and last error code through aggregate diagnostics. Export freshness remains unknown absent an upstream revision.

| Request or outcome | Required response |
| --- | --- |
| POST `/api/photos/by-filenames/persons` | Ordered `filenames`, at most 500. Above that return 400. No silent truncation. |
| First page | `refresh=verify` or explicit `force`. Return `meta.schemaVersion`, `corpusSha256`, counts, `indexStatus` and `sourceFreshness`. |
| Subsequent page | `refresh=snapshot` and pinned `expectedCorpusSha256`. No source scan. Absent index or changed digest returns 409 with `PEOPLE_INDEX_UNAVAILABLE` or `PEOPLE_CORPUS_MISMATCH`. |
| Per-name result | Echo the filename. Give `resolvedFilename` and a deterministic union of people for an exact key or a unique alias. An exact key wins. Distinct candidates are ambiguous. |
| Unresolved | Status `missing`, `ambiguous` or `invalid`, null resolution and empty array. Preserve status. An empty array alone proves nothing. |
| Failure | No sources returns 503 `PEOPLE_INDEX_NO_SOURCES`. Fail verification on read errors. Keep last good pinned reads isolated from failures. |

## PF3 · Release gates

Run the [operator checks](../../skills/verify-people-index/SKILL.md). Also inject termination before and after publication, concurrent readers on two generations, same-size edits with preserved timestamps, tampered cache bytes, vanished sources and a legacy client. Require deterministic parity, one publication per successful build and no mixed page. Measure cold parsing, verified disk reuse and warm p50/p95 latency separately. Record CPU, memory, source reads and queue delay. Warm lookup timings cannot establish end-to-end selection speed.
