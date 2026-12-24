---
id: photo-filter-rfc-0010
kind: research-inquiry
status: draft
stage: proposed
visibility: public-safe
sensitivity: low
canonical_path: rfcs/0010-durable-people-index.md
relations: [{type: uses_method, target: photo-filter-people-index, href: ../wiki/people-index.md, context: Verify the bulk contract.}]
---
# RFC 0010 — Keep the people index across restarts

**Proposed · 24 December 2026** · [Photo Select RFC 0022](https://github.com/openhouse/photo-select/blob/feature/open-weights/docs/rfcs/0022-selection-people-snapshot.md)

## Why

A photographer should be able to restart Photo Filter without paying the cost
of parsing every album again. The [bulk index](0008-content-addressed-people-index.md)
already resolves hundreds of filenames in one call. It lives in memory.
The older single-file route can repeatedly scan an album and queue readers
behind one another.

## Decision

Persist an immutable, private generation of the index. Keep RFC 0008’s
ordered source paths and byte hashes. Bind the generation to the corpus
digest, schema and resolver version. Verify source bytes before reuse.
A matching generation can skip parsing. A changed source requires a new
generation. Keep Apple Photos freshness `unknown` without upstream evidence.

Share one build across callers. Validate the complete replacement in a
temporary directory and publish it atomically. Readers see one generation
per request. A failed build preserves the last good generation and reports
the error. Never claim an old generation passed a new verification.

## Agreement with Photo Select

Use `POST /api/photos/by-filenames/persons` with up to 500 names. Start
with `verify`, then use `snapshot` and `expectedCorpusSha256`. Preserve
request order and one result per name. A missing index or changed digest
returns 409. No usable sources returns 503.

Only an exact match or a unique alias can establish that a record has
no usable names. Keep missing, ambiguous and invalid results distinct.
Preserve duplicate membership unions and the existing single-file API.

## Rollout and proof

Compare old and new answers on synthetic albums before enabling disk
reuse. Test interrupted publication, concurrent refresh and a corrupt
cache. For 170,000 distinct names, require 340 full pages and zero
source reads during pinned lookups. Time initial verification separately.

Roll back to the in-memory bulk service if parity fails. Preserve every
published selection snapshot and all source exports.

[Acceptance criteria](../docs/specs/durable-people-index.md) · [Operator guide](../skills/verify-people-index/SKILL.md) · [Evidence](../wiki/people-index.md)
