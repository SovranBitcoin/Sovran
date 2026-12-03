# Private message text is saved on the phone without encryption of its own

Status: accepted
Date: 2026-12-03

## Context

Decrypted private message text is saved in app storage at three places, so the message list opens
without decrypting everything again:

- the NIP-04 cache and the NIP-17 gift-wrap cache, both built by
  [createPubkeyScopedCache](../../shared/lib/cache/createPubkeyScopedCache.ts);
- the nearby-chat store,
  [bitchatDmMessages](../../features/bitchat/stores/bitchatDmMessages.ts), which is the only copy of a
  message that arrived over Bluetooth.

Bearer ecash is already kept out of both Nostr caches: an entry that holds a token or a NUT-18 proofs
payload stays in memory and is not loaded from a saved blob. The nearby-chat store does save such a
message, because dropping it would lose unredeemed money on restart.

Two other designs were weighed. Encrypting these stores under a new key in the phone's secure storage
keeps messages opening at once, and adds a key whose loss makes the only copy of nearby messages, and
any token in them, unreadable. Keeping nothing on the phone means decrypting again at every launch and
losing nearby-chat history, with any unredeemed token in it, on restart.

## Decision

The owner decided on 2026-12-03 to leave message storage as it is.

- Anyone who can read these files can read the wallet database beside them, which holds spendable
  ecash in clear. Encrypting message text alone protects the lesser asset.
- A new key is a new way to lose saved data, taken on to close a display-privacy gap.
- Messaging is planned to move to White Noise (Marmot), so the old stores are not worth a new stored
  format, a key migration and a plan for what an older build does with an encrypted blob.
- The published wording already says so: the store description says messaging encrypts supported DMs
  "for recipients, not all metadata or local storage", and the privacy text says "Not all local app
  data is encrypted by Sovran". Profile scoping is not encryption at rest.

## Consequences

- Message text can be read from a copy of the app's storage: an unlocked or compromised phone, or an
  iOS device backup. Android backups are off (`allowBackup: false`).
- Nothing saved changes, so no migration and no upgrade risk.
- The rule that keeps bearer ecash out of the Nostr caches stays.
- This is to be looked at again if the wallet database itself is encrypted: messages would then go
  under the same key in one design.
