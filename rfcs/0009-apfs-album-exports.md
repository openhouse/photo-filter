# RFC 0009 — Independently editable album exports on APFS

**Status** — Implemented on the paired application branches. **Companion** — [Photo Select RFC 0015](https://github.com/openhouse/photo-select/blob/feature/open-weights/docs/rfcs/0015-apfs-clone-materialization.md).

## What a curator should be able to do

An explicitly permitted ordinary copy uses the source’s fractional timestamp values. The album tests exercise the modification time through the same storage routine that handles cross-volume exports. [Album materialization tests](../backend/tests/api.album-materialization.test.js)

Export the same rendition of a photograph into two albums. Open either JPEG in Finder, edit it, and keep the canonical rendition and the other album intact. On one APFS volume, creating those two files should initially cost roughly the metadata for two directory entries and file records. New JPEG conversions, changed renditions and later edits can allocate real image data.

## Evidence at proposal time

| Path | Behavior at the proposal baseline |
| --- | --- |
| [Canonical library export](../backend/utils/export-images.js) | OSXPhotos uses an update database and can convert a source to JPEG. This step establishes the rendered bytes that subsequent exports can share. |
| [Album preparation](../backend/utils/prepare-album.js) and [on-demand materialization](../backend/utils/materialize-album-image.js) | Both call the [copy helper](../backend/utils/clone-file.js). It reports `clone` after best-effort `COPYFILE_FICLONE`, can fall back to a hard link, and removes an existing destination before replacement. The on-demand path can also return an existing name without checking its rendition. |
| [Export All](../backend/controllers/api/export-all.js) | A pre-existing destination increments `skipped`. Every non-skip success from the helper increments `cloned`, including a link or ordinary copy. |
| [Top-N](../backend/controllers/api/export-top-n.js) | Score folders, each person's `_all`, and the album-wide `_all` use `fs.copy` on already-rendered album files. Each of these writes needs the same independently editable file contract. |

## Implemented export contract

1. Bind each source to the Photos asset, rendition or version, and canonical exported bytes. Keep album membership and the current filename/collision rules. A repeated filename alone cannot establish a match. A change to the canonical rendition must preserve every existing curatorial version.
2. Resolve the actual source and destination parent. For same-volume APFS, request a clone using a primitive that reports failure when cloning is unavailable. A successful strict clone can be reported as `cloned`. A best-effort return, matching hashes or a shared device number alone cannot establish sharing. Album files intended for editing must have independent file identities. A hard link aliases edits back to its source.
3. Record requested operation, observed outcome, and fallback reason separately. Use `copied` for an explicit full copy, `reused` for an existing verified rendition, and `unknown` when evidence is missing. Reuse makes no claim about historic sharing. A same-volume rename is `moved` and applies only when relocation was requested. Exporting from the library must preserve its source. Only a policy permitting full copies can fall back after an unsupported-clone or cross-volume result. A clone-required export must stop and identify the cause. Disk-full and permission errors must surface directly.
4. Build and verify a new file at a unique sibling path. Publish atomically with collision protection. Serialize competing writers or use a no-clobber operation and reconcile the winner. Retrying after an interruption must preserve the source and the last complete destination. Hold an unexpected, edited, or unversioned existing destination for review. Apply this rule to each album-preparation and export entry point, including Top-N overwrites.
5. Preserve existing response fields for clients. Count only confirmed clones as `cloned`. Distinguish copied, reused, unknown, missing and failed items, and document how these map to legacy counters without double counting. Reconcile each attempted item with its receipt before marking an export complete. Keep file-level records local. Handle existing datasets through a read-only inventory first. Rebuilding old assets is a separate operation.

## Acceptance cases

Exercise the application routes using disposable, synthetic fixtures. Use the same source through eager and on-demand preparation, Export All and Top-N. Run the physical checks on the target volume with the runtime used by the installed application.

| Case | Required observation |
| --- | --- |
| One rendition occurs in two albums and several Top-N folders | Memberships and hashes agree. Each editable file has its own inode. A strict native clone control and an explicit byte-copy control distinguish shared and private allocation on the test volume. The candidate matches the clone control before edits. |
| One output is edited in place | Its hash changes, the source and sibling hashes stay fixed, and the changed output acquires private storage. Record observed allocation independently from the operation receipt. |
| The host cannot clone or the destination crosses a volume | Clone-required reports the cause and leaves the old destination intact. Copy-permitted records `copied` and the fallback reason. Neither counts a confirmed clone. |
| Retry, concurrent export, disk-full, and subsequent Photos edit | Equal verified editions can be reused. Existing selections survive collisions, ordinary failures and rendition changes. No partial destination or second accounting entry appears. |
| Legacy file with a matching name or hard-linked inode | Inventory identifies unknown provenance or shared mutable identity. The normal export leaves the existing selection intact and reports the conflict. |

The companion RFC covers the Finder handoff and recursive selects. Its shared verification method should carry the same synthetic file across both projects. Application counters, summed file lengths, and a decrease in free space during unrelated activity cannot establish the physical savings of this repair.

## Running and interpreting the repair

The preparation, lazy JPEG, Export All and Top-N paths bind the actual indexed resource, Photos UUID and SHA-256. Canonical collision suffixes survive multiple album memberships. When Photos metadata records an adjustment, the exporter resolves the indexed edited JPEG for that UUID and holds the item if it is missing. Existing album filenames stay stable across an authorized original-to-edited refresh. Both applications use the same journal and extended-attribute format. The macOS default requires a strict clone. Export request bodies can set `copyPolicy` to `allow-copy` and can separately request `refreshRenditions: true`. The journal retains the displaced edition on a successful guarded refresh. An edited, hard-linked or unverified destination prompts a conflict.

HTTP 200 indicates a complete Export All or Top-N. HTTP 409 includes per-outcome counts and up to 100 issue details. `total` counts each requested output once. `skipped` mirrors `reused` and `errors` counts failed and unknown items. A missing canonical resource is counted under `missing`. Successful Top-N collection also counts its person-wide and album-wide outputs. Full file-level records stay with the export.

The [shared acceptance specification](https://github.com/openhouse/photo-select/blob/feature/open-weights/docs/specs/apfs-clone-materialization.md), [operator skill](https://github.com/openhouse/photo-select/blob/feature/open-weights/skills/verify-apfs-photo-copies/SKILL.md) and [calibrated workflow receipt](https://github.com/openhouse/photo-select/blob/feature/open-weights/evals/reports/apfs-materialization.json) cover the cross-project handoff. Backend regression coverage includes two distinct assets with identical timestamps and basenames, a multi-digit producer suffix, an on-demand request and a locally edited selection.

### Historical library-clone adoption

The library keeper is the indexed rendition of a particular Photos asset. A historical album image and Export All JPEG may each need an independent clone of it. Preserve both destinations’ own metadata and verify the displaced originals before registering replacements.

Run `node backend/scripts/adopt-historical-clones.mjs manifest.json` after staging and atomically exchanging the named files. The private manifest supplies `albumUUID`, `filename`, `assetId`, library-relative `resource`, full `sha256`, and `libraryId`. Its `copies` array contains one entry per `kind` (`album` or `export-all`), the new `destinationId` and `displaced` with an absolute `path` and old `id`. Each file ID has decimal string fields `dev` and `ino`.

The command resolves album membership against the current export index and measures APFS sharing. Registration requires independently editable files, matching whole-file hashes and zero private target bytes. A successful retry keeps the same operation ID. Unrecognized existing receipts remain held. Reopen the regular export in a fresh process and inspect both receipts before releasing the displaced files. Store real photo identities and receipts in the private case record.

Preserve the historical destination’s quarantine state wherever the staged JPEG can reproduce it. Verify the exact value or absence, the independently assigned provenance, all historical dates and the shared image allocation. Keep the indexed library file’s own metadata intact.

For a historical repair, set `PF_HISTORICAL_HASH_SCRATCH` to the real path of a private, operator-owned directory on the same APFS volume. Adoption and subsequent export then read photo bytes through disposable clones of pinned file descriptors. The input file retains its access time. An unavailable clone or unsuitable scratch directory stops the check. An operator may select the keeper’s quarantine value for an explicitly named cohort. The repair verifies that exact value or absence on every destination and records macOS provenance separately.

If an existing macOS provenance record changes, the curator can elect to preserve the old record and accept the value macOS assigned to the replacement. Before exchanging files, write both exact values to private history on a separate physical disk with the photo digest, both file IDs and the existing file’s change time. Read back the saved decision and records, confirm that the backup names the mounted keeper volume, then compare the replacement’s live record before releasing the original. The quarantine choice is recorded separately. [Cross-project acceptance specification](https://github.com/openhouse/photo-select/blob/feature/open-weights/docs/specs/apfs-clone-materialization.md#whole-volume-keeper-coverage)

### Retaining an earlier album rendition

An album can select an adjusted edition while its existing JPEG still contains the original rendering. To preserve that JPEG, include `selectedResource` in the historical manifest. It names the album’s current indexed edition. The existing `resource` names the edition whose bytes are in the historical file. Both resources must belong to the same Photos asset. The operator verifies the two producer records, both library files, the historical destination and its independent recovery copy before exchange.

Registration records both resource names and gives the file a retained album or retained Export All role. Run `node backend/scripts/adopt-historical-clones.mjs --verify-retained manifest.json` in a fresh process to reopen it. The command checks the existing file, its native sharing and its registered identity. An ordinary export holds an occupied retained path, including when a caller asks to refresh renditions. The album continues to select its current version. Missing membership and ambiguous ownership require separate evidence.

A historical Top N directory identifies an album, a person filter and a score attribute. Read the current album metadata, apply the same score ordering as the export, and compare all selected names with the existing directory. Resolve their precise indexed renditions, including filename collisions. Register the verified copies with their score role and reopen them from their registered album parents. Repeating Top N must reuse each existing file identity. [Ranked export regression](../backend/tests/api.album-materialization.test.js)
