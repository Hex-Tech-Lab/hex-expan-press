# 0063 — R2 Sync Freshness and Overwrite Contract

**Status:** Accepted (2026-10-27, founder decision: "proceed with A + B as recomm")
**Date:** 2026-10-27
**Supersedes:** the presence-only skip in `scripts/sync-supabase-to-r2.ts` (merged PR 105), which treated any successful HEAD as "already synced" and wrote with an unconditional PUT.
**Superseded-by:** —

## Context

The Supabase-to-R2 sync skipped any object that already existed in R2, with no comparison of versions. A changed source at the same key therefore stayed stale in R2 indefinitely. Its PUT was unconditional, so two overlapping runs could let older bytes land last. Verified in code on 2026-10-27: `sync-supabase-to-r2.ts:221-225` (presence skip) and the unconditional PUT in `putR2Object`. Cloudflare's R2 documentation confirms that `PutObject` evaluates `If-Match` and `If-None-Match` atomically against the committed object, and that concurrent `If-None-Match: *` writes yield one winner and `412` to the rest.

## Decision

1. **Source-version marker.** Every object written by the sync stores the Supabase Storage ETag of its source in the metadata header `x-amz-meta-supabase-etag`. The ETag comes from the Supabase listing (`metadata.eTag`).
2. **Skip rule.** The sync skips an object only on an exact match between the stored marker and the listed source ETag. Presence alone never skips.
3. **Conditional writes.**
   - Absent object: `PUT` with `If-None-Match: *` (create-once).
   - Existing object: `PUT` with `If-Match` set to R2's own ETag, read by the HEAD earlier in the same item (refresh).
   - A `412` response is a failed run item with the error "R2 precondition failed (concurrent write); re-run sync". The sync does not retry or overwrite inside the same run.
4. **Signed preconditions.** The conditional headers and the `x-amz-meta-*` header are included in the SigV4 signed headers, so R2 authenticates them. The host-only signature used before this decision is not sufficient for them.
5. **Inconclusive reads never mean absence.** `statR2Object` returns `exists: false` only on a confirmed 404. Any other status or a network error throws, and the sync records a failure without writing.
6. **Unversioned input refused.** A listed object with no ETag is not synced. An R2 object with no ETag is not overwritten, because the write could not be conditioned.
7. **Counters.** `uploaded` increments on a successful PUT, before verification. `verified` increments only when a post-write HEAD shows the expected source marker. A successful PUT whose verification fails counts as `uploaded: 1, verified: 0, failed: 1`.
8. **Missing-marker policy.** Objects written before this decision carry no marker. They are refreshed once, with `If-Match`, and carry the marker from then on. Consequence: one re-upload per legacy object, then none.
9. **Download-time freshness gate.** `R2StorageAdapter.createSignedDownloadUrl` serves the R2 copy only when its stored `x-amz-meta-supabase-etag` equals the ETag from a fresh Supabase listing made for that request. Any mismatch, missing marker, unknown ETag, or listing timeout falls back to the Supabase copy. The check is a point-in-time comparison: it does not guarantee that the source is unchanged after the check.

## Consequences / Tradeoffs

- **Easier:** a changed source is picked up at the same key. Concurrent runs cannot silently overwrite a newer object.
- **Harder:** the adapter now exposes `statR2Object` (ETags and marker) alongside the boolean `headR2Object`, which remains for existing callers.
- **Accepted cost:** every run issues one HEAD per listed object that carries an ETag, as before, one additional HEAD after each write, and one GET of the source object per download. That GET returns the bytes and the ETag of those bytes together. The sync stamps the listed ETag, and it refuses the write unless the served ETag equals the listed one, so the stamp is the ETag of the bytes written. The sync issues no re-list after the download. Each download issues one uncached Supabase listing (the download-time freshness gate, item 9), started only after the R2 HEAD completes. An object absent from R2 issues no listing, and a failed HEAD issues none either. Its timeout is 5 s, and the listing is aborted when the timeout fires (ledger entry 2026-10-28T09:13:17Z records the decision).
- **Known failure mode to watch:** a `412` in a run means another writer touched the same key. The run reports it as failed so a human re-runs it. It does not guess which writer is correct.
- **Live verification: confirmed 2026-10-29** on a dedicated scratch bucket (`expanpress-live-check-scratch`) in the same account and endpoint, using a bucket-scoped token that was revoked afterward. Results: create when absent written; create again 412; stale If-Match 412; correct If-Match written and the ETag changed. The bucket, object and token were removed afterward. The check did not run against `expanpress-release-files`. The PR #112 description's claim of a live check on that bucket is not recorded in the agent ledger.

## Sources

- `scripts/sync-supabase-to-r2.ts` (freshness loop, counters) and `src/adapters/storage/r2.adapter.ts` (`statR2Object`, `putR2ObjectIf`, signed headers).
- Cloudflare R2 documentation, "Consistency" (conditional writes) and "S3 API extensions" (conditional operations in `PutObject`), checked 2026-10-27.
- PR 105 review, items on stale skip, concurrency, counters, and missing marker. Verdicts recorded in `docs/agent_ledger.jsonl`.

## Amendment 1 (26 December 2026): a release file on sale never changes

The address of a release file holds the file's SHA-256 as a folder: `release/<sha256>/<file name>` (`payments/src/release_key.ts`). A
changed file gets a new address, so what a creator approved and a buyer paid for stays what it was.

- **Launch:** `scripts/ops/launch_product.ts` refuses a book, also one already live, whose address does not hold its approved SHA-256. It still
  downloads the R2 copy and compares it.
- **Copy:** `scripts/sync-supabase-to-r2.ts` refuses bytes that are not those the address names. An address without a fingerprint is
  copied as before. A copy that already carries the marker of the source is skipped (item 2) and its bytes are not compared again.
- **Trust boundary:** someone with the R2 write key can replace the copy and keep its marker. Only the launch compares the R2 bytes.
- **Books uploaded before this** (the sandbox sample) keep their address. They need a new upload before a launch through the command.
- **Known limit:** closed by amendment 2.

## Amendment 2 (26 December 2026): the buyer gets the approved file

- **Download:** for an address that holds a SHA-256, `R2StorageAdapter` serves the R2 copy whenever there is one with a marker (item 1). It
  does not read the source (item 9), because only the copy step writes markers, and it puts only the bytes the address names there. A file replaced in Supabase Storage therefore does
  not reach the buyer. The Supabase file is served only when R2 has no marked copy, cannot be reached or does not answer in time, and each of
  those is reported. An address without a SHA-256 follows item 9 as before.
- **Launch gate:** `enforce_launch_gate` also runs when only `release_path` of a live book changes, and refuses a live book whose address does
  not hold its `release_sha256`, or has `.` or `..` as a part or a
  slash at the start, two slashes together, a part that starts or ends with a space, or a character other than letters, digits, space and `_ . / -` (`supabase/migrations/20261226140000_launch_gate_release_path.sql`). A new file for a live book needs the
  new hash and the new address in one write.
- **Trust boundary:** as in amendment 1, someone with the R2 write key can replace a copy and keep its marker.
- **Still open:** while R2 has no copy or is down, a file replaced in Supabase Storage behind its address is served, and only the report of
  the missing copy shows it. The launch
  compares the bytes of both files, R2 and Supabase; a download compares none.

Cases: `docs/testing/pairwise/release_download.model.txt` and `docs/testing/pairwise/launch_release_path.model.txt`.
