---
id: photo-filter-rfc-0011
kind: research-inquiry
status: draft
stage: implemented
implementation: Synthetic library checks passed. Live library acceptance pending.
visibility: public-safe
sensitivity: low
canonical_path: rfcs/0011-people-refresh.md
relations: [{type: uses_method, target: photo-filter-people-index, href: ../wiki/people-index.md, context: Trace a name correction to a bulk answer.}]
---
# RFC 0011 — Carry name corrections across album copies

**Implemented and tested offline · 24 December 2026** · [Photo Select RFC 0023](https://github.com/openhouse/photo-select/blob/feature/open-weights/docs/rfcs/0023-people-review.md)

## Why

A photographer can correct a name long after exporting an album. The
same asset can belong to several albums. Rebuilding the [index](0010-durable-people-index.md)
from older exports would preserve the obsolete labels in all of them.

## Decision

Preview name changes with `npm run people:sync`. Read each exported asset
UUID once per pass through the local Photos library. Check original
filenames and reject conflicting asset identities. A name correction may
leave image timestamps unchanged, so each pass checks the full metadata
inventory. Only differences from the exports go into the private correction
file. No image export is required.

Apply a reviewed plan by digest. Recheck the library binding, source bytes,
prior edition and proposed changes under a writer lock. Publish atomically
and preserve prior editions. A replacement list supersedes every album
copy of that UUID. An empty list withdraws previous labels.

## Boundaries and recovery

A UUID identifies an asset. Tentative labels remain literal. The procedure
cannot establish a person's identity, consent or iCloud freshness. It
leaves original media, album exports and earlier selections intact.
New or removed assets still require the album export workflow.

The next verification incorporates the edition for both single and bulk lookups. An automatic single-file verification leaves the last bulk pin intact. On source drift,
preview again. On corruption, preserve the evidence and restore a verified
private backup. Reviewing changes in Photo Select never starts a paid run.

[Acceptance criteria](../docs/specs/people-refresh.md) · [Operator guide](../skills/verify-people-index/SKILL.md) · [Synthetic checks](../evals/people-refresh.test.mjs)
