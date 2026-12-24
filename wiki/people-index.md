---
id: photo-filter-people-index
kind: method
status: draft
visibility: public-safe
sensitivity: low
canonical_path: wiki/people-index.md
relations: [{type: related_to, target: photo-filter-rfc-0010, href: ../rfcs/0010-durable-people-index.md, context: Review durable publication.}]
---
# How do we know which names belong to a photograph?

In the [shared example](../evals/people-page.json), the second lookup uses a unique alias. Both of the first two records name Robin. The third record exists and has no names. If the third record disappeared from the export, the lookup would be missing. Those are different outcomes.

```mermaid
flowchart LR
  A[Album exports] --> B[Verify bytes and matching rules]
  B --> C[Publish one generation]
  C --> D[Pinned lookup pages]
  D --> E[Photo Select snapshot]
  B -->|failure| F[Report error and preserve prior generation]
```

[The existing index](../rfcs/0008-content-addressed-people-index.md) runs in memory. The [service evaluation](../evals/people-index.test.mjs) reads a synthetic source once and serves 340 pages. It also checks stale pins, failed refresh, ambiguous aliases and the shared page.

[Durable publication](../rfcs/0010-durable-people-index.md) remains proposed. Follow the [spec](../docs/specs/durable-people-index.md) and [checks](../skills/verify-people-index/SKILL.md) before handing a generation to [Photo Select](https://github.com/openhouse/photo-select/blob/feature/open-weights/docs/rfcs/0022-selection-people-snapshot.md). Never infer Apple Photos freshness from this graph.
