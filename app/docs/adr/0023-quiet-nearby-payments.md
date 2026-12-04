# 23. Nearby discovery is wallet-scoped; payment identity is transport-independent

Date: 2026-10-03
Status: Accepted

Amended 2026-11-28 (owner decision): Bluetooth no longer runs from Home or in
the background. Discovery runs only while a nearby view (Nut Drop, its peer
list, the BitChat network sheet or a Bluetooth chat) is in front and the app is
active, because the always-on mesh was the app's largest constant battery cost.
Views hold the radio; the discovery owner alone commands it. It stops at once
in the background, and 400 ms after the last hold otherwise, so moving between
two nearby views does not restart the mesh. That grace only delays the final
stop: whether a start is issued, and on which mesh, follows from the holds that
exist as native is called, so a closed chat never causes a public join, and its
last hold's release returns a held wallet view to the wallet mesh at once. A public
start native already has cannot be called off: its stop is queued behind it, with no
grace, and nothing is published or sent meanwhile. A
mesh switch forgets every verified capability. A failed start is stopped, shown as
Bluetooth unavailable and tried again while the hold lasts. A failed stop, or a
command native does not answer within 15 s, is tried again too, with no view open
(after nine attempts, every minute and in the foreground only): nothing starts until
a stop has succeeded. A receiver must therefore have a nearby view in front to be found.
Send does not hold the radio: its Nut Drop entry opens the view that does.
Amended 2026-11-29 (owner decision): while a nearby person is being paid, the
amount step and the mint and note pickers over it hold the wallet mesh too, in
front and in the foreground only, until the flow closes, the recipient is no
longer a nearby person, or the delivery journal has the payment. Also 2026-11-29
(owner decision): the journal then holds the wallet mesh itself, whatever is in
front, for that payment's first Bluetooth delivery, which is made as soon as the
token exists. That hold ends when the attempt settles or is skipped, or after 15 s:
from capture, and once more from the attempt's start, so at most 30 s. It lasts
through `inactive`, where a view's hold does not, and ends in the background, after
which the payment keeps its ordinary retry schedule. Later attempts hold nothing. The
paragraph below describes the earlier behaviour. Payment identity, the journal
and delivery over Nostr are unchanged.

Home prepares a directory of nearby wallets and their Nostr profiles. Send and
NutDrop consume that directory; a receiver need not open a payment screen.
The directory may start cold, and operating-system suspension still limits
background work. “Passive” describes the user's experience, not a radio that
never advertises or connects: two listeners alone cannot exchange capabilities.

## Stock clients control their own notifications

Normal wallet activity uses a distinct BLE service. An explicitly visible chat
or network view opts into the public Bitchat mesh, using a single restarted
engine with an instance-scoped discovery UUID. Leaving that surface releases
public participation. This avoids unsolicited public membership and favorite
notifications during normal wallet use.

There is an unavoidable reachability tradeoff: a wallet hidden from stock mesh
members cannot also rely on those members as its sole relay path. Public mesh
routing remains available during explicit public participation. We do not promise
simultaneous invisible discovery and stock relay reachability. Service UUIDs are
filters, not access control, anonymity, or protection from radio observation.

## A recipient must control its advertised keys

Native announce and favorite fields are self-assertions. A short-lived signed
Nostr capability binds the standing request to the remote static key authenticated
by Noise XX. Payment rows require a fresh valid capability, matching P2PK lock key
and compatible request. Profile metadata is display information; a signature
proves key control, not a real-world identity or reputation.

The nearby standing request has its own durable identity, independent of the
Receive screen's request rotation. Trust-set changes withdraw the old advertised
capability while a replacement is prepared. Old request operations remain able
to reconcile payments already in flight.

## One operation owns funds; transports only deliver

Nearby sends are P2PK-only. Failure to create a lock blocks the send instead of
silently switching to bearer ecash. Before execution, a profile-bound secure vault
binds the send operation to its exact recipient and request. Closing or changing
a UI session cannot redirect that operation's token.

The journal persists one NUT-18 payload and the original signed Nostr envelope
before publication. Bluetooth and Nostr may deliver concurrently. Both enter
Coco's incoming request API, whose canonical payload identity prevents duplicate
receives. Native ACKs and relay acceptance are delivery progress, not settlement.
Retries reuse the operation, payload and signed envelope. Bluetooth uses a new
transport message ID when retrying because its ACK precedes durable JS ingestion.

Radio input is checked for recipient lock, known request, trusted accepted mint
and DLEQ before it can occupy the durable inbox. Storage failure never resets
custody state or permanently poisons the retry loop. A rejected request payload
is retained encrypted because Coco can discard it; rejection is not receipt and
must not trigger a second automatic receive. Legacy token DMs remain receive-only
compatibility input, with their existing trust and DLEQ checks.

For a legacy Bluetooth token receipt, the receive queue stores the Bluetooth
peer ID. A verified peer present at settlement can supply the history row's
counterparty. If recovery finishes after restart and the peer is gone, history
shows the Bluetooth badge alone. The queue does not retain a Nostr key solely
to identify that peer later.

## Evidence has boundaries

The [wire contract](../../modules/bitchat-module/docs/README.md) describes
compatibility and native patch ownership. Tests cover signed identity binding,
lock-only policy, operation-bound delivery, storage failure, original-envelope
replay, rejected payload retention, profile isolation, and direct Send navigation.
A physical scenario, `nearby-select-from-send`, once selected a receiver from Send
while the receiver stayed on Home. It no longer applies: a receiver on Home is not
discoverable and Send does not turn the radio on, so both people open Nut Drop.
Its file left with the old end-to-end harness.

Type checks, JavaScript bundles and native simulator compilation do not prove
Bluetooth interoperability or actual settlement. iOS/iOS, iOS/Android and
Android/Android notification silence, background/resume, profile/radio changes,
public mesh routing, and simultaneous delivery/crash recovery remain explicit
[device verification work](../../../docs/follow-ups/README.md).
