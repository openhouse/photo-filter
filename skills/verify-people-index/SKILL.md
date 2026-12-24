---
name: verify-people-index
description: Check Photo Filter’s bulk filename contract offline and distinguish verified export data from proposed disk persistence.
---

# Verify a people index

Read [RFC 0010](../../rfcs/0010-durable-people-index.md) and [PF1–PF3](../../docs/specs/durable-people-index.md). Use a disposable checkout with Node 20 and installed workspace dependencies. Keep personal exports and production servers outside the test.

1. From the repository root run `node --test evals/people-index.test.mjs` and `npm --prefix backend run evals:people-index -- --runInBand`. HTTP fixtures need ephemeral loopback ports.
2. Compare `evals/people-page.json` byte for byte with Photo Select’s copy. The same response must pass the consumer test. A missing file, skipped test or mismatched corpus is unresolved.
3. Count a source read separately from a lookup. Expect one synthetic source read for the initial build and none during 340 pinned pages. Report fixture size, count, errors and which checks used the actual service.
4. For a future disk implementation, repeat PF3 with disposable exports and a private empty cache. Confirm interrupted publication preserves the previous generation. A successful in-memory test cannot close PF1.
5. On drift, withhold promotion. Keep original exports intact. Avoid live refresh, private log excerpts and model calls. Report source freshness separately.
