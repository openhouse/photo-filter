---
id: photo-filter-rfc-0010
kind: research-inquiry
status: draft
stage: implemented
implementation: Offline checks passed. Production acceptance pending.
visibility: public-safe
sensitivity: low
canonical_path: rfcs/0010-durable-people-index.md
relations: [{type: uses_method, target: photo-filter-people-index, href: ../wiki/people-index.md, context: Verify the bulk contract.}]
---
# RFC 0010 — Keep the people index across restarts

**Implemented and tested offline · 24 December 2026** · [Photo Select RFC 0022](https://github.com/openhouse/photo-select/blob/feature/open-weights/docs/rfcs/0022-selection-people-snapshot.md)

## Why

A photographer should be able to restart Photo Filter without paying the cost
of parsing every album again. The [bulk index](0008-content-addressed-people-index.md)
resolved hundreds of filenames in one call but lost its state on exit.
The earlier single-file route repeatedly scanned an album and queued readers
behind one another.

## Decision

Persist an immutable, private generation of the index. Keep RFC 0008’s
ordered source paths and byte hashes. Bind the generation to the corpus
digest, schema and resolver version. Verify source bytes before reuse.
A matching generation can skip parsing. A changed source requires a new
generation. Keep Apple Photos freshness `unknown` without upstream evidence.

Share one build across callers. Validate the complete replacement in a
private staging file and publish its manifest atomically. Readers see one generation
per request. A failed build preserves the last good generation and reports
the error. Never claim an old generation passed a new verification.

## Agreement with Photo Select

Use `POST /api/photos/by-filenames/persons` with up to 500 names. Start
with `verify`, then use `snapshot` and `expectedCorpusSha256`. Preserve
request order and one result per name. A missing index or changed digest
returns 409. No usable sources returns 503.

Only an exact match or a unique alias can establish that a record has
no usable names. Keep missing, ambiguous and invalid results distinct.
Merge repeated album observations unless distinct known asset UUIDs
contradict the match. In that case report ambiguity. [RFC 0011](0011-people-refresh.md)
defines how reviewed corrections supersede older labels. Preserve the
existing single-file response shape.

## Single-file follow-up

The [three GET routes](../backend/docs/people-by-filename.md) use the same
verified index and apply reviewed updates. Concurrent requests share one
verification. Subsequent names use the in-memory maps for 60 seconds.
An automatic GET recheck can advance that view while a bulk reader keeps
its pin. Explicit verification publishes to both. A failed verification
blocks stale GET results. See [PF4](../docs/specs/durable-people-index.md#pf4--single-filename-lookups)
and the [HTTP measurements](../wiki/people-index.md#how-fast-is-one-filename).

## Rollout and proof

The [offline checks](../backend/tests/services/people-index.test.js) cover
termination on either side of publication, concurrent refresh, source
changes and cache corruption. The [benchmark](../backend/scripts/evaluate-people-cache.mjs)
served 170,000 synthetic names in 340 pages with zero source reads
after verification. Real library timing and production acceptance remain open.

Set `PF_PEOPLE_DISK_CACHE=0` before starting the backend for in-memory
operation. Preserve private corrections, published selection snapshots
and source exports.

[Acceptance criteria](../docs/specs/durable-people-index.md) · [Operator guide](../skills/verify-people-index/SKILL.md) · [Evidence](../wiki/people-index.md)
