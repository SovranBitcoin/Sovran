# Coco offline exact send patch

`ops.send.prepare` in Coco `master` (540cb2f) refreshes mint data once the
stored copy is older than five minutes and throws `MintFetchError` when the
mint is unreachable. Sending proofs the wallet already holds creates no
outputs and needs nothing from the mint, so without this patch an exact send
fails after five minutes offline, and always after a cold start offline.

With the patch, `ops.send.prepare({ mintUrl, amount, offline: true })` selects
and reserves stored proofs in one transaction with no mint request, no active
keyset and no seed. It refuses with `OfflineSendError` before reserving
anything when no exact selection exists (`no_exact_match`) or when combined
with a send target, `forceSwap` or `coverReceiverFees` (`unsupported_option`).

That is the extent of the claim: preparing the send and creating its token
need nothing from the mint. Once `execute` has committed the pending send,
Coco's proof-state watcher, where it is running, may try to observe it with
`POST /v1/checkstate`. The send does not wait for that request and stands
whether or not it is answered; offline it simply fails and is retried later.
Nothing persisted changes: the prepared operation is the same as any other
exact one. Why the app needs it: [ADR 0019](../docs/adr/0019-an-exact-send-needs-no-mint.md).

Selection takes the largest proof that still fits. For power-of-two
denominations that finds an exact sum whenever one exists; for other
denominations it can miss one and the send is refused. The amount screen
decides "exact" by the same walk (`wallet/src/offline.ts`), so it offers the
nearest amounts Coco will send instead of promising one it will not.

## What the recipient receives

"Exact" is face value on both sides. Redeeming is a swap, and the mint charges
each input its keyset's NUT-02 `input_fee_ppk`, so the recipient of proofs from
a fee-charging keyset receives less than the token says. The sender's token
screen states it (`Mint fee to redeem: -1 sat · Recipient receives 3 sats`),
read from the keyset fees Coco stored; nothing is shown when the fee is zero or
a keyset is not stored.

Where the fee is the whole token (a lone 1-sat proof of a keyset charging 100
ppk costs 1 sat to redeem), the recipient's wallet rejects it. Coco will still
send it offline, so the app does not offer it: `wallet/src/offline.ts` replays
Coco's selection with each note's fee and leaves such an amount out of "exact"
and of the nearest amounts, and the token screen of one that already exists
says the recipient cannot redeem it on its own. This is the one place the
screen is stricter than Coco.

Selection does not weigh that fee. Holding a 4 from a keyset charging 100 ppk
and two free 2s, it sends the 4 and the recipient receives 3, where the two 2s
would have delivered all 4. Among equal amounts it already prefers the cheaper
keyset; it does not compare compositions. Preferring, among the exact
compositions, the one with the lowest total redemption fee is a change to
selection in the source commit, so it is listed for the upstream pull request
below and not carried here. `app/__tests__/sendTokenRecipientFee.test.ts` pins
today's choice and the figure shown for it.

## Source

[`sources/coco-core/0001-offline-exact-send.patch`](sources/coco-core/0001-offline-exact-send.patch)
is the change as a commit on Coco `master` 540cb2f, with its unit tests, docs
and changeset. It is [cashubtc/coco#533](https://github.com/cashubtc/coco/pull/533)
(open, unreviewed on 2026-11-28) rebased without conflict. Review that file,
not the bundle diff.

## Rebuild

1. In a Coco checkout at the pinned commit, `git am` every file in
   `sources/coco-core/` in order, `bun install`, then in `packages/core` run
   `bun run test:unit` and `bun run build`.
2. An unmodified build of the pinned commit reproduces the published `dist/`
   byte for byte. Rename the patched build's content-hashed chunks to the
   published names and rewrite the references to them.
3. `bun patch @cashu/coco-core`, copy the patched `dist/` in,
   `bun patch --commit node_modules/@cashu/coco-core --patches-dir app/patches`.
   Before copying, check `stat -c %h node_modules/@cashu/coco-core/dist/index.js`
   prints `1`. Bun installs are hard links into one cache shared by every
   checkout on the machine, so writing through a link rewrites the installed
   Coco of all of them (this happened on 2026-12-01).
4. Update the digests in `app/__tests__/cocoCoreUnmodified.test.ts`: the
   SHA-256 of the patch file (`PATCH_SHA256`) and of every file it changes as
   installed (`PATCHED_FILE_SHA256`), taken after
   `rm -rf node_modules/@cashu/coco-core && bun install --frozen-lockfile`:
   `sha256sum "app/patches/@cashu+coco-core+<version>.patch" node_modules/@cashu/coco-core/dist/*`.
   The guard fails until they match, and on any later change to the patch or
   the installed bundle.

## How the app reads its notes

The amount screen and the send machine decide from the notes the wallet holds.
Both read them with `proofRepository.getAvailableProofs`, the read Coco's own
selection starts from (ready, not reserved, not in flight), through
`wallet/src/core/cocoInternals.ts`; Coco has no public call for it. Until
2026-11-28 they called `manager.proofService`, which this Coco does not have,
caught the error and read "no notes", so no offline send was ever attempted in
the app whatever this patch did. A read that fails is now reported as "notes
unavailable", and `wallet/__tests__/integration/coco-internals-shape.test.ts`
fails by name if an upgrade moves the internal.

Built on 2026-12-01 with 2,513 Coco unit tests passing.
`wallet/__tests__/integration/offline-send-stale-mint.test.ts` runs the app's
send against the installed bundle with a dead network,
`offline-send-held-notes.test.ts` runs it from the notes the real tracker
reads, and
`app/__tests__/cocoCoreUnmodified.test.ts` checks the patch reaches no further.

## Before proposing upstream

cashubtc/coco#533 is a draft. An independent review of this patch (2026-11-28)
asks for the following before it leaves draft. None is in `0001`, which stays
identical to the pull request; each is a change to make there, with the test
that would cover it. Nothing here has been sent upstream.

1. **A selected proof's keyset must be of the requested unit.** Selection reads
   proofs by the stored row's `unit`. A row whose `unit` contradicts its
   keyset's unit is selected, and the token says the requested unit while
   carrying another unit's proof. Check each selected proof against
   `keyChain.getKeyset(proof.id)` before reserving, and refuse otherwise
   (a third `OfflineSendReason`, say `keyset_unit_mismatch`), online exact
   sends included.
   *Test:* in `OfflineSend.test.ts`, save a `ready` row with `unit: 'sat'` and
   the id of a `usd` keyset, prepare `{ amount, unit: 'sat', offline: true }`,
   and expect the refusal with nothing reserved; the same row beside a real
   sat proof of the same amount sends the real one.

   Not carried as a second source commit, because Sovran cannot be shown to
   store such a row. A row's unit comes from the operation that created the
   proof, whose outputs are made with that unit's keys (mint, the swap of a
   receive or a send's change, melt change), from a restore, which passes the
   keyset's own unit (`restoreKeysetForMint`, and Coco's `WalletApi.restore`),
   or from migration `025_proof_unit`, which copies the keyset's unit. A token
   whose unit contradicts its proofs' keysets is refused at receive
   (`Token proof keysets: Unit mismatch`). The migration falls back to `sat`
   only when the keyset row is missing, which is the case for a database
   upgraded from before `015_reset_keysets_for_string_denoms` (Sovran 0.0.61
   and earlier), and those builds held only sats
   (`app/__tests__/cocoDatabaseUpgrade.test.ts`). The wallet now names the
   unit on every send, so a send in cents never reads sat rows at all
   (`wallet/__tests__/integration/send-unit.test.ts`).

2. **Say what happens to proofs whose keyset is not stored, or is past its
   final expiry.** `0001` sends a proof whose keyset is not stored, as an
   online exact send does, treating its fee as unknown, and it does not read
   the keyset's `final_expiry` (NUT-02), so a proof the mint will no longer
   redeem can be handed over offline. Decide whether such proofs are left out
   of selection or refuse the send, and say so in `send-operations.md`.
   *Tests:* a proof of an unstored keyset beside a stored one of the same
   amount (the stored one is sent); alone (the policy's outcome, nothing
   reserved on a refusal); a keyset whose `finalExpiry` is in the past, with
   the clock fixed, and one whose expiry is still ahead.

3. **Specify the selection contract for denominations that do not divide one
   another.** Largest-first misses sums that exist (a 4 and two 3s hold 6).
   Either state that as the contract ("exact when the largest-first walk lands
   on the amount") or search completely within a stated bound; and among exact
   compositions prefer the one with the lowest total redemption fee (see "What
   the recipient receives").
   *Tests:* `[4, 3, 3]` for 6 pinned to whichever contract is chosen; a
   property test against brute-force subset enumeration for up to twelve
   proofs of arbitrary denominations; a 4 from a keyset charging 100 ppk beside
   two free 2s, for 4, selecting the two 2s.
   Sovran's screen mirrors the current rule, and the property test in
   `wallet/__tests__/integration/offline-send-stale-mint.test.ts` fails when
   the two stop agreeing: change `wallet/src/offline.ts` with the contract.

4. **Document the watcher.** `offline` covers prepare and the token's
   creation. Once the send is pending, the proof-state watcher may call
   `/v1/checkstate`; a host that must stay silent has to disable or pause it.
   *Test:* with the watcher enabled and a request spy, no request through
   `prepare`, none but `/v1/checkstate` after `execute`, and the operation
   `pending` while every request fails (the app-side copy of this is in
   `offline-send-stale-mint.test.ts`).
