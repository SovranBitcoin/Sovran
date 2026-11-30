# Cashu payment-request compatibility patch

The registered patch for `@cashu/cashu-ts@5.0.0-rc.4` preserves NUT-18
`mp` and NUT-26 tag `0x09`. It adds the optional ninth constructor parameter
`mintsPreferred`, preserving the first eight arguments and the published
ESM/types entry points used by the app and wallet.

The patch also rejects NUT-18 `sm` and NUT-26 tag `0x0a`. The installed SDK
otherwise silently discards these required payment-method constraints. The
wallet reads them itself before the SDK sees the request
(`wallet/src/payment-request-methods.ts`) and hands the SDK a copy without
them. It pays only from a mint that melts the request unit by a listed method
and owes no method fee (`supportedMethodsRefusal`); any other mint is refused
before proofs are prepared, because the wallet cannot add the fee yet. A
request whose methods cannot be read still reaches the SDK unchanged and is
rejected.

The change to `sm` and net input-fee handling is in
[NUT-18 revision df1ca22](https://github.com/cashubtc/nuts/blob/df1ca22e77756556223ab05cea89500402922a3e/18.md).
The wallet regression uses its published preferred-mint/method-fee test vector
and an independently constructed NUT-26 supported-method TLV.

The rc.4 decoder refuses CBOR `nutroot` and TLV tag `0x0b`. The
[source backport](sources/cashu-ts/0001-refuse-unsupported-nutroot.patch)
includes two fixtures generated with rc.14. A nutroot-only request is unpayable.

rc.14's semantic lock builder normally writes both nutroot and NUT-10.
Its payer selects the encoding by the bound output keyset. rc.4 understands
keyset versions `00`, `01` and `02` but lacks nutroot outputs. Sovran can
use the P2PK alternative because pinned Coco 58abfae filters `02` from both
cached and refreshed Send metadata before selecting active keys. Its P2PK
handler forces a swap to locked outputs before reserving inputs. Sovran
checks for active, verified pre-v3 keys in the request unit. Recheck these
invariants when upgrading Coco or cashu-ts.

## Supported behavior and limits

Strict requests restrict payment to their listed mints. Advisory requests rank
listed mints first and permit other funded trusted mints, including during
NFC currency switching. The wallet removes only the advisory list in the
private input copy passed to Coco's legacy outgoing parser.

Nostr payment payloads use the request's `i` field and explicitly prepare proofs
in its unit. An absent identifier is omitted. NFC refuses locked requests before
reserving proofs. Nostr sends can apply an untagged P2PK lock. HTTP and in-band
preparation use Coco's P2PK validation and retain the requested tags.

Incoming Coco 2.0.0 request claims reject untrusted mints and mints outside the
durable operation's list. Both receive screens therefore emit strict requests
and explain why Preferred is disabled. Enabling it needs an add/trust-mint
claim workflow with durable resume; ordinary token recovery is insufficient.

Coco's default send handler currently emits the gross requested amount and its
public durable prepare API has no recipient-fee option. NFC, Nostr, and HTTP
payment requests therefore require verified zero-fee keysets for the request
unit before preparing proofs. This includes inactive keysets, whose existing
proofs can be selected without a swap. Charged, missing, or unknown fee data
stops the payment with an actionable alternative; fees in unrelated units do
not block it. Ordinary token sends are unaffected. Supporting fee-bearing
requests requires a durable implementation of NUT-18's net-amount contract.

## Installation and verification

The patch is installed through the root `patchedDependencies` registration.
Run `bun install` after switching branches; do not manually reapply it to an
already patched dependency. Keep the patch under `app/patches` and retain only
one registration. Bun's internal `.bun-tag-*` markers do not belong in patches.

The final review verified application against pristine published 5.0.0-rc.4
ESM and declaration files, and ran the installed wallet's full tests and
TypeScript check. Real Numo taps, fee-bearing settlement, and native timing
remain separate device checks.

Remove or revise the patch when a Coco-compatible SDK exposes `mintsPreferred`
and method constraints. Merely decoding `sm` is insufficient: the wallet must
honor it before sending. Recheck constructor compatibility on upgrades.
