# Refresh people metadata by asset UUID

This operator action updates the **people index** from Apple Photos. Verified changes reach both bulk and [single-file readers](durable-people-index.md#pf4--single-filename-lookups). Original images, exported album files, album membership and existing Photo Select snapshots stay unchanged. The scope is the set of assets already present in active album metadata. Use the existing export workflow for new, removed or moved assets.

## Preview and apply

From the Photo Filter checkout, with the intended local storage profile and Apple Photos library selected, run the following preview. It requires Node 20 and the backend Python environment with osxphotos. It reads library metadata and writes no overlay.

```sh
node backend/scripts/sync-people.mjs
```

Read the aggregate report. `assets` counts distinct UUIDs, `changedAssets` counts changed name lists, `changedRows` counts affected album occurrences and `retractions` counts changed assets whose new list is empty. If `sourceChanged` is true, comparison uses the current raw exports because the previous overlay is unverified for those bytes. Rebinding can be necessary even with zero name changes.

To publish, replace the placeholder with the reviewed `planSha256` from that preview.

```sh
node backend/scripts/sync-people.mjs --apply '<planSha256>'
```

A fresh preview is required if any input changes. A no-op returns `published: false`. A successful publication becomes visible at the next bulk verification. Existing pinned readers retain their verified generation until refresh. A changed digest requires a new set of pinned pages. This action never queues a model request.

## Acceptance criteria

1. Scan every active metadata source selected by the people index. Require a valid asset UUID and original filename. Reject conflicting filename keys, duplicate UUIDs within one source and inconsistent UUID-to-original mappings. Keep ambiguous original stems ambiguous.
2. Query each distinct asset UUID once per pass through one local library session. Check the returned UUID and original filename. Reject missing or trashed assets, malformed results and a change in the previously bound library path. A name edit may leave file modification times unchanged. Scan the metadata census on each pass and persist only differences from the exports.
3. The Apple Photos names replace older exported spellings for that UUID in every matching album. An explicit empty result withdraws earlier labels. Preserve literal tentative descriptions. A label alone establishes neither a person's identity nor consent. Library path and asset checks cannot establish iCloud synchronization. Keep `sourceFreshness` unknown.
4. Serialize writers using a process lock. Recompute the approved digest over the library path hash, active source binding, predecessor digest and ordered corrections. Recheck source bytes before publication. Verify the staged checksum, flush and publish atomically. Keep prior editions by SHA-256 in the private `.people-sync` directory under the configured local root. Never expose names or paths in CLI reports. Protect that directory like the underlying exports.
5. Refuse a stale, unreadable, corrupt or redirected overlay. On source drift, preview again and publish a new generation. On corruption, preserve evidence and restore a verified matching private backup. Never delete the overlay to suppress errors. A pinned reader can finish the edition it already holds.

## Offline verification

Run `node --test evals/people-refresh.test.mjs`. The [synthetic tests](../../evals/people-refresh.test.mjs) exercise the [operator command](../../backend/scripts/sync-people.mjs), [library adapter](../../backend/scripts/people_by_uuid.py) with a fake database, [overlay validation](../../backend/scripts/people-sync-overlay.js) and [bulk consumer](../../backend/services/people-index.js) including durable cache restarts. Production acceptance still needs a supervised preview and review of known edits in the intended library.

## Interrupted activation

Back up the private `.people-sync-required` marker together with `.people-sync`.
A missing activated directory or missing current edition returns `PEOPLE_SYNC_MISSING`.
Keep any staging directory for recovery. Restore a verified edition with its marker
and source binding before allowing new readers. An existing selection continues
using its own verified edition. Removing both artifacts would lose the activation evidence.
