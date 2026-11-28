# Coco offline exact send patch

`ops.send.prepare` in Coco `master` (58abfae) refreshes mint data once the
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
is the change as a commit on Coco `master` 58abfae, with its unit tests, docs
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
4. Update the digests in `app/__tests__/cocoCoreUnmodified.test.ts`: the
   SHA-256 of the patch file (`PATCH_SHA256`) and of every file it changes as
   installed (`PATCHED_FILE_SHA256`), taken after
   `rm -rf node_modules/@cashu/coco-core && bun install --frozen-lockfile`:
   `sha256sum "app/patches/@cashu+coco-core+<version>.patch" node_modules/@cashu/coco-core/dist/*`.
   The guard fails until they match, and on any later change to the patch or
   the installed bundle.

Built on 2026-11-28 with 2,512 Coco unit tests passing.
`wallet/__tests__/integration/offline-send-stale-mint.test.ts` runs the app's
send against the installed bundle with a dead network, and
`app/__tests__/cocoCoreUnmodified.test.ts` checks the patch reaches no further.
