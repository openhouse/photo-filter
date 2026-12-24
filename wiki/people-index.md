---
id: photo-filter-people-index
kind: method
status: maintained
visibility: public-safe
sensitivity: low
canonical_path: wiki/people-index.md
relations:
  - {type: related_to, target: photo-filter-rfc-0010, href: ../rfcs/0010-durable-people-index.md, context: Review durable publication.}
  - {type: related_to, target: photo-filter-rfc-0011, href: ../rfcs/0011-people-refresh.md, context: Review a name change.}
---
# How do we know which names belong to a photograph?

In the [shared example](../evals/people-page.json), the second lookup uses a unique filename alias. Both of the first two records name Robin. The third exists and has no names. If the third vanished from the export, the lookup would be missing. Those are different outcomes.

A malformed name field stops verification and the correction preview. For example, `"persons": "Robin"` needs a corrected export. Treating it as an empty list would silently remove a person from consideration. Existing pinned readers keep their earlier verified answers.

[Durable verification](../rfcs/0010-durable-people-index.md) checks the export bytes and any published corrections. [Name refresh](../rfcs/0011-people-refresh.md) reads the local Photos library only when the operator requests it. A correction to one asset can change the answer in several albums. A tentative label remains tentative.

```mermaid
flowchart LR
  A[Album exports] --> B[Verify active bytes]
  P[Local Photos library] --> R[Preview existing asset UUIDs]
  R -->|Reviewed digest| C[Private corrections]
  C --> B
  B -->|Match| D[Reuse disk generation]
  B -->|Changed| E[Parse and publish]
  B -->|Failure| F[Keep previous snapshot and report failure]
  D --> J[Verified generation]
  E --> J
  J -->|Explicit verification| G[Pinned bulk pages]
  J -->|First use or next check| K[Single filename lookup]
  K --> L[Exact or unique alias]
  K --> M[Missing or ambiguous]
  F --> N[Block unverified filename answers]
  G --> H[Photo Select snapshot]
  H --> I[Review changes against an earlier selection]
```

## What the checks establish

One [synthetic benchmark](../backend/scripts/evaluate-people-cache.mjs) on Node 20.19.6 measured 170,000 records in two fresh processes on 24 December 2026. Both processes verified the same digest, read one source once, then served 340 pages with zero additional source reads.

| Setup | Verification and setup | Median page | 95th percentile page | Peak process memory |
| --- | ---: | ---: | ---: | ---: |
| Parse and publish | 1,416.51 ms | 0.26 ms | 0.40 ms | 434.84 MiB |
| Verify and reuse disk | 330.17 ms | 0.28 ms | 0.38 ms | 289.97 MiB |

These measurements cover service calls on a single synthetic album. They exclude HTTP, a live Photos library, model execution and filing. The [service tests](../backend/tests/services/people-index.test.js) exercise interrupted publication, conflicting asset IDs and recovery. The [refresh tests](../evals/people-refresh.test.mjs) use a simulated library. Real changes still need local review. Upstream freshness remains unknown.

## How fast is one filename?

The [HTTP benchmark](../evals/people-filename-performance.mjs) used one synthetic album per run on Node 20.19.6. Each fresh server received 129 **different** filenames. The first request selected the final row. Next came 64 serial requests and a burst of 64 concurrent requests. The test validated every response and counted streams opened on the album metadata file.

| Version and album size | First request | Serial p95 | Burst p95 | Metadata streams opened |
| --- | ---: | ---: | ---: | ---: |
| [Earlier controller](https://github.com/openhouse/photo-filter/blob/a17dc83b5ba7f8823a06b45b1111601c591382fa/backend/controllers/api/filename-controller.js), 10,000 | 174.0 ms | 120.89 ms | 4,192.86 ms | 258 |
| [Indexed controller](../backend/controllers/api/filename-controller.js), 10,000 | 142.3 ms | 0.88 ms | 10.45 ms | 1 |
| Indexed controller, 170,000 | 1,549.2 ms | 1.04 ms | 10.08 ms | 1 |

The earlier route scanned for an album, then reopened the metadata to find people. Requests for a busy album queued behind one another. The new route reads the index even for names it has never seen. In both indexed tests the 128 warm requests opened zero source streams. These are individual loopback trials. Real exports can contain more albums and larger records. A new verification still reads the source bytes.

[All three URL forms](../backend/docs/people-by-filename.md) follow the same [refresh rules](../docs/specs/durable-people-index.md#pf4--single-filename-lookups). The [route tests](../backend/tests/api.people-by-filename.test.js) exercise a missing record, a new tag, a correction and a withdrawal. Updates affect future lookups. Archived selection evidence keeps its original names.

Check whether the client used bulk pages or fell back to single requests before attributing a production slowdown to this route. Measure completed selection groups over time separately.

## Follow a change

Use the [operator guide](../skills/verify-people-index/SKILL.md) with the [index](../docs/specs/durable-people-index.md) and [refresh](../docs/specs/people-refresh.md) criteria. Photo Select preserves what a [selection](https://github.com/openhouse/photo-select/blob/feature/open-weights/docs/rfcs/0022-selection-people-snapshot.md) received. A later [review](https://github.com/openhouse/photo-select/blob/feature/open-weights/docs/rfcs/0023-people-review.md) can flag affected decisions without resubmitting work.

The [paired HTTP test](https://github.com/openhouse/photo-select/blob/feature/open-weights/evals/people-http.mjs) uses two copies of a synthetic asset. A reviewed withdrawal reaches a new selection while an earlier selection can reopen its original labels offline.
