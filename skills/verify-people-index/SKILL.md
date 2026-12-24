---
name: verify-people-index
description: Verify Photo Filter's single-filename and bulk people index, rehearse recovery, and preview or apply reviewed Apple Photos name changes.
---

# Verify a people index

Read [RFC 0010](../../rfcs/0010-durable-people-index.md) and [RFC 0011](../../rfcs/0011-people-refresh.md). Separate the offline checks from any use of the photographer's library.

## Rehearse offline

1. Use Node 20, Python 3 and installed workspace dependencies in an isolated checkout. From the repository root run `npm run evals:people-index`. HTTP fixtures need temporary loopback ports. The Python adapter test uses a fake database.
2. Compare [the shared page](../../evals/people-page.json) byte for byte with Photo Select's copy. Check ambiguous UUIDs, retractions, corrupt data, process interruption and stale pins against [PF1–PF4](../../docs/specs/durable-people-index.md).
3. Run `npm run evals:people-performance`. Require the same corpus digest in two fresh processes, one source read each, 340 full pages and zero additional source reads. Report setup latency separately from warm page latency. Keep private records out of logs and screenshots.

4. Run `npm run evals:people-filename`, then `BENCH_PHOTOS=170000 npm run evals:people-filename`. The synthetic server binds to an ephemeral loopback port. Check all 129 distinct bodies and the one cold and zero warm source stream counts. Report the 64-caller burst p95 separately from serial p95 and first use. Use `BENCH_ROOT` only for a trusted baseline checkout, since comparison mode disables the stream gate.
5. Check all three [GET routes](../../backend/docs/people-by-filename.md) with the automated fixtures. Review a rename, removal, ambiguous alias and malformed source. After 60 seconds a GET can advance independently of a bulk reader. An explicit POST refresh updates both. Check the two digests and the last error before relying on a result.
6. For production diagnosis, first establish whether Photo Select used bulk pages or logged a fallback. Keep names, filenames and payloads out of reports. Time completed groups separately. Leave an active selection and its service alone until a supervised handoff.

## Review a local metadata change

Only run this section for a requested library operation. Confirm the intended storage profile, local Photos library, file access and `backend/venv` with osxphotos. Protect the local root and its private history.

1. Run `npm run people:sync` to preview. This reads the full metadata inventory for existing assets. Review the asset, album-row and retraction counts and `sourceChanged`. Check a known change locally. The aggregate digest alone cannot verify a person's identity.
2. To publish an approved preview use `npm run people:sync -- --apply '<planSha256>'`, substituting the exact digest. A changed plan requires a fresh preview. A no-op reports `published: false`. See [refresh criteria](../../docs/specs/people-refresh.md).
3. Verify a new bulk page, then submit subsequent pages with its digest. Check a corrected and an unaffected record. A 409 requires discarding staged pages and verifying anew. Never fill missing names from an outage. Check the [status fields](../../docs/specs/durable-people-index.md) without sharing names or paths.

## Recover

If source validation fails, check the local export against [PF1](../../docs/specs/durable-people-index.md). Preserve the rejected source for review and regenerate it from verified data. Never substitute empty arrays for malformed fields. Verify again before preparing a new correction plan.

On publication failure keep previous snapshots and evidence. A bad cache payload triggers a rebuild. For memory-only operation set `PF_PEOPLE_DISK_CACHE=0` before a planned backend restart. This preserves corrections. On a stale correction file repeat preview and review. If activated corrections are missing or corrupt, preserve the `.people-sync-required` marker and restore a verified private backup. A refresh grants no permission to resubmit photographs.

From a trusted Photo Select checkout with installed dependencies, run `npm run evals:people-http -- /path/to/photo-filter`. It uses loopback, a temporary synthetic library and both real services. A withdrawal must clear a tag in the new selection, preserve the older snapshot offline and leave both exports unchanged.
