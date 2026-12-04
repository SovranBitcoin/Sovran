# Persistence map

Every durable thing a Sovran build has written, by epoch, and what the 0.1.4 candidate
(`5651d4720`) does with it on the first launch after an upgrade. Second artifact of the
[persistence release safety](https://github.com/SovranBitcoin/Sovran/blob/main/.agents/skills/persistence-release-safety/SKILL.md)
procedure.

Built 2026-10-10 from `surface.sh` run on every store build's commit
([epoch-diff.txt](epoch-diff.txt)) and from two independent source reads (the full
`audit-2026-10-10` role reports were archived out of the repo). Paths are abbreviated: `G/` is
`app/shared/stores/global/`, `P/` is `app/shared/stores/profile/`, `L/` is `app/shared/lib/`,
`T/` is `app/__tests__/`. A reference reads `path:line@revision`.

The tables record what was true of the candidate **before** the fixes this audit led to. The
[evidence ledger](evidence-ledger.md) says what changed and what is still open.

## Epochs

An epoch is a run of releases with the same durable surface. Which builds fall in which
epoch is in [release-provenance.md](release-provenance.md).

| Epoch | Version range | Representative commit | Durable surface change and evidence |
|---|---|---|---|
| E1 | 0.0.1–early 0.0.2 | `957eed9ea` | Redux `SOVRAN`, version 30; no whitelist. Cashu uses the HD child’s **raw 32-byte private key** as seed. `helper/redux/store/index.ts:95@957eed9ea`; `helper/cashu/wallet.ts:37@957eed9ea`. |
| E2 | Later 0.0.2; subsequent 0.0.1 builds; 0.0.11–0.0.12 | `7327ed3b6` | Redux version 40; raw-child Cashu seed remains. `helper/redux/store/index.ts:239@7327ed3b6`; `helper/cashu/wallet.ts:36@7327ed3b6`. |
| E3 | 0.0.13 | `26162bd91` | Redux version 72; Cashu switches to BIP39 seed from stored `nut13` mnemonic. `helper/redux/store/index.ts:271@26162bd91`; `helper/cashu/wallet.ts:43@26162bd91`. |
| E4 | 0.0.17–0.0.18 | `47dda63e7` | Redux version 74. `helper/redux/store/index.ts:275@47dda63e7`. |
| E5 | 0.0.21 | `d4aa2a883` | Redux version 91. `helper/redux/store/index.ts:322@d4aa2a883`. |
| E6 | 0.0.22–0.0.24 | `a09fe2d54` | Redux version 120; migration 101 recomputes `nut13` using profile-array index. `helper/redux/store/index.ts:274@a09fe2d54`; `helper/redux/store/index.ts:353@a09fe2d54`. |
| E7 | 0.0.45 | `bab1c891f` | Redux version 251; mnemonic-to-SecureStore migration 151, settings migration 152; bare Zustand mint/settings/pricelist stores; Coco `coco.db`. `redux/store/index.ts:479@bab1c891f`; `stores/settingsStore.ts:200@bab1c891f`; `helper/coco/manager.ts:84@bab1c891f`. |
| E8 | 0.0.51 builds 1–4 | `3d34a34bd` | Adds audit, KYM and Routstr stores. `stores/auditMintStore.ts:90@6d67b2ead`; `stores/kymMintStore.ts:89@6d67b2ead`; `stores/routstrStore.ts:392@6d67b2ead`. Earlier builds’ names were verified with `git grep`. |
| E9 | 0.0.51 builds 5–9 | `6d67b2ead` | Adds BTCMap cache. `stores/btcMapStore.ts:346@6d67b2ead`. |
| E10 | 0.0.52 | `8d56486bf` | Adds scan history and transaction locations; settings gains P2PK/location preferences. `stores/scanHistoryStore.ts:166@8d56486bf`; `stores/transactionLocationStore.ts:91@8d56486bf`; `stores/settingsStore.ts:239@8d56486bf`. |
| E11 | 0.0.53–0.0.56 | `99eb79aaa` | Scan history includes transaction linking. `stores/scanHistoryStore.ts:36@99eb79aaa`; `stores/scanHistoryStore.ts:159@99eb79aaa`. |
| E12 | 0.0.58 | `59a27ff7a` | Adds profile list, mint distributions, search history and swaps. Account 0 uses bare keys; others use `:profile:<index>`. `stores/profileStore.ts:119@59a27ff7a`; `helper/profileScopedStorage.ts:31@59a27ff7a`. |
| E13 | 0.0.60 | `c998c51cf` | Adds NPC mint selection; additional settings. `stores/npcMintStore.ts:122@c998c51cf`; `stores/settingsStore.ts:375@c998c51cf`. |
| E14 | 0.0.61 | `a838d5bc3` | Adds social store, derived-key/Cashu-mnemonic caches and per-account migration markers; profile blob gains `cocoMigrationComplete`. `stores/nostrSocialStore.ts:320@a838d5bc3`; `helper/secureStorage.ts:7@a838d5bc3`; `stores/profileStore.ts:138@a838d5bc3`. |
| E15 | 0.0.62 | `19388f0e3` | Profile keys become `:profile:<pubkey>`; global migration marker; imported-nsec and Cashu-seed records; mint-profile cache. `shared/lib/migrations/globalMigrations.ts:41@19388f0e3`; `shared/lib/nostr/secureStorage.ts:9@19388f0e3`; `shared/stores/global/mintProfileStore.ts:67@19388f0e3`. |
| E16 | 0.0.63 | `28bf7713a` | Adds lifecycle, wallpaper files/store, profile themes, split-bill groups and transaction distribution. `shared/stores/global/walletLifecycleStore.ts:52@28bf7713a`; `shared/stores/global/wallpaperStore.ts:271@28bf7713a`; `shared/stores/profile/splitBillTransactionsStore.ts:409@28bf7713a`. |
| E17 | 0.1.0 | `88fad9741` | Schema-backed `persistConfig`, normally version 1; mint/NPC version 2; secure-key index; BLE messages, metadata/decryption caches and Whitenoise storage. `shared/stores/profile/mintStore.ts:62@88fad9741`; `shared/lib/nostr/secureStorage.ts:12@88fad9741`; `features/whitenoise/storage/asyncStorageBackend.ts:59@88fad9741`. |
| E18 | 0.1.1 | `4203ea8ec` | Consolidates four mint caches; adds signer stores/secrets, feed policies, own-content/media, redemption queue, annotations and data-migration level; social version 2, settings version 3. `shared/stores/global/mintMetadataStore.ts:365@4203ea8ec`; `shared/stores/profile/dataMigrationStore.ts:41@4203ea8ec`; `shared/stores/global/settingsStore.ts:418@4203ea8ec`. |
| E19 | 0.1.2–0.1.3 | `148ebd085`, `d9ad12c4b` | App moves under `app/`; profile/theme version 2, settings version 4; relay metadata. Supplied surfaces differ only in app version/build fields. `G/profileStore.ts:127@HEAD`; `P/themeStore.ts:62@HEAD`; `app/shared/stores/global/relayMetadataStore.ts:123@148ebd085`. |
| E20 | HEAD, 0.1.4 | `5651d4720` | Routstr version 3 and secure vaults; BTCMap moves to cache file; rejected durable blobs get preservation copies; additional stores and nearby-payment journal. `P/routstrStore.ts:1487@HEAD`; `G/btcMapStore.ts:319@HEAD`; `L/persist/preserveUnreadable.ts:63@HEAD`; `app/features/nearPay/lib/nearbyPayments.ts:83@HEAD`. |

## Stores, keys, secrets and files

Common reader behavior:

- HEAD profile key: `<name>:profile:<pubkey>`; bare-key fallback exists only without a profile. `L/cashu/profileScopedStorage.ts:104@HEAD`, `:142@HEAD`.
- Index migration copies account-0 bare keys and other accounts’ numeric suffixes **only when `profile-store` already supplies their pubkeys**. Existing destination wins; old source is removed. `L/migrations/globalMigrations.ts:138@HEAD`, `:154@HEAD`.
- `persistConfig` defaults to version 1 and an **identity migration**, so legacy Zustand version 0 is not rejected merely for lacking a migrator. Schema rejection returns defaults; ordinary durable stores preserve the original at `<name>:unreadable[:profile:<pubkey>]` before overwrite, or at `<name>:unreadable:2[:profile:<pubkey>]` when the first holds other bytes; with both taken the save is refused. `L/persist/persistConfig.ts:135@HEAD`, `:174@HEAD`; `L/persist/preserveUnreadable.ts:26@HEAD`.

Each row applies from its listed introduction through later epochs unless its outcome says removed.

| Epoch | Item / released shape | Released shape evidence | HEAD reader | Outcome | Existing test |
|---|---|---|---|---|---|
| E1–E14 | Redux `persist:SOVRAN`; versions 30/40/72/74/91/120/251; **no whitelist**, whole root | `helper/redux/store/index.ts:95@957eed9ea`; `redux/store/index.ts:558@bab1c891f` | No reader; current registries are `L/migrations/globalMigrations.ts:336@HEAD`, `L/migrations/dataMigrations.ts:40@HEAD` | Ignored, left on disk; Redux migrations never run | **NO TEST** |
| E1–E14 | Redux Nostr profiles: phrase, nsec, root xpriv/xpub, `nut13`, identity/current profile; contacts/follows/messages/search | `app/onboard/animate.tsx:125@a09fe2d54`; `helper/redux/nostr/reducer.ts:85@a09fe2d54` | `L/nostr/secureStorage.ts:335@HEAD`; `G/profileStore.ts:288@HEAD` | No Redux import. HEAD reads SecureStore and Zustand instead | **NO TEST** |
| E1–E14 | Redux Cashu profiles: proofs, counters, mints, transactions; shared keys/keysets/info/audits | `helper/redux/cashu/reducer.ts:24@a09fe2d54`, `:60@a09fe2d54` | No Redux importer in `L/migrations/dataMigrations.ts:40@HEAD` | Ignored, left on disk; pre-Coco balances/pending data not imported | **NO TEST** |
| E1–E14 | Redux settings, pricelist, Bitrefill, VPN and eSIM state | `helper/redux/store/reducer.ts:16@a09fe2d54` | No Redux reader in current migration registries above | Ignored, left on disk | **NO TEST** |
| E7–E15 | `persist:root` compatibility/cleanup key | `stores/migrateSettings.ts:27@bab1c891f`, `:93@bab1c891f` | No HEAD reader; `G/settingsStore.ts:473@HEAD` reads `settings-store` | Ignored, left on disk. Actual Redux key was `persist:SOVRAN` | **NO TEST** |
| E7+ | SecureStore `user_mnemonic`: root phrase | `helper/secureStorage.ts:8@bab1c891f`, `:37@bab1c891f` | `L/nostr/secureStorage.ts:335@HEAD` | Same key read; valid BIP39 retained. Invalid/read-error records preserved; recovery path used | `T/secureStorageLifecycle.test.ts:126@HEAD`, case “keeps an existing valid seed without RNG or writes”; `:208`, corrupt-phrase case |
| E14+ | `derived_keys_<index>`: npub/nsec/pubkey/privateKeyHex/mnemonicHash | `helper/secureStorage.ts:167@a838d5bc3`, `:193@a838d5bc3` | `L/nostr/secureStorage.ts:628@HEAD`; `L/nostr/loadAccountKeys.ts:151@HEAD` | Matching cache read; old hash mismatch causes rederivation and overwrite | **NO TEST for every released cache shape** |
| E14+ | `cashu_mnemonic_<index>`: `{value,mnemonicHash}` | `helper/secureStorage.ts:171@a838d5bc3`, `:221@a838d5bc3` | `L/nostr/secureStorage.ts:644@HEAD`; `L/nostr/loadAccountKeys.ts:133@HEAD` | Matching cache read; mismatch rederived/overwritten | **NO TEST for historical hash transition** |
| E15+ | `cashu_seed_<index>`: cached BIP39 seed/hash | `shared/lib/nostr/secureStorage.ts:16@19388f0e3` | `L/nostr/secureStorage.ts:675@HEAD` | Read; invalid-length cache deleted and subsequently rederived | `T/secureStorageLifecycle.test.ts:232@HEAD`, “deletes a cached Cashu seed whose decoded length is not 64 bytes” |
| E15+ | `imported_nsec_<pubkey>` | `shared/lib/nostr/secureStorage.ts:17@19388f0e3` | `L/nostr/secureStorage.ts:716@HEAD`; `L/nostr/loadAccountKeys.ts:84@HEAD` | Same key read; decoded pubkey must match profile; otherwise recovery/re-import | **NO TEST for complete release-upgrade path** |
| E7–E18 | `migrations_complete`; later `migrations_complete_<index>` | `helper/secureStorage.ts:258@a838d5bc3`, `:263@a838d5bc3` | Tombstone only: `L/nostr/secureStorage.ts:694@HEAD` | Ignored on launch; retained until explicit deletion | **NO TEST for skipped unfinished Redux migration** |
| E17+ | `secure_key_index`: secret-key deletion inventory | `shared/lib/nostr/secureStorage.ts:26@88fad9741` | `L/nostr/secureStorage.ts:553@HEAD` | Retained/read for enumeration; newly written keys added | `T/secureStorageLifecycle.test.ts:248@HEAD`, “clears caller and indexed orphan keys, deleting the index last” |
| E7+ | `settings-store`: theme/language/display/experimental/terms; later currency, P2PK, location, onboarding/mock/routing preferences | `stores/settingsStore.ts:200@bab1c891f`; `:239@99eb79aaa`; `:344@59a27ff7a` | `G/settingsStore.ts:473@HEAD` | Versions 0–3 migrate to 4; developer/mock settings reset, ordinary settings retained; retired fields stripped. Global theme handled separately | `T/settingsStorePersistResilience.test.ts:207@HEAD`, developer-reset case; `:259`, legacy acceptance case |
| E7+ | `mint-store`: `selectedMints`; E17+ scalar `selectedMint` | `stores/mintStore.ts:103@bab1c891f`; `shared/stores/profile/mintStore.ts:62@88fad9741` | `P/mintStore.ts:165@HEAD`, migration `:89@HEAD` | Index keys renamed where profile list exists; v0/v1 picks first nonempty map value; v2 read with additive defaults | **NO TEST for all old maps/skipped bootstrap** |
| E7+ | `pricelist-store`: `{pricelist,lastUpdated}` | `stores/pricelistStore.ts:137@bab1c891f` | `G/pricelistStore.ts:107@HEAD` | Bare key retained; additive server timestamp defaults | `T/persistRoundTrip.test.ts:320@HEAD`, legacy-price timestamp cases |
| E8–E17 | `audit-mint-store`: `{cache}` | `stores/auditMintStore.ts:90@6d67b2ead` | `G/mintMetadataStore.ts:638@HEAD` | Imported into unified metadata; raw audit detail reduced to scalar summaries; old key deleted | `T/mintMetadataStore.test.ts:65@HEAD`, “merges the four legacy blobs into one entry and drops review rows” |
| E8–E17 | `kym-mint-store`: `{cache}` | `stores/kymMintStore.ts:89@6d67b2ead` | `G/mintMetadataStore.ts:683@HEAD` | Scores/counts imported; raw recommendations dropped; old key deleted | Same test above |
| E15–E17 | `mint-profile-store`: `{cache}` | `shared/stores/global/mintProfileStore.ts:67@19388f0e3` | `G/mintMetadataStore.ts:677@HEAD` | Followers/reputation imported; old key deleted | Same test above |
| E17 | `mint-info-cache`: `{byMintUrl}` | `shared/stores/global/mintInfoCache.ts:102@88fad9741` | `G/mintMetadataStore.ts:664@HEAD` | Identity imported; old key deleted | Same test above |
| E9+ | `btcmap-store`: places/detail caches | `stores/btcMapStore.ts:346@6d67b2ead` | `G/btcMapStore.ts:319@HEAD`; `L/persist/fileCacheStorage.ts:65@HEAD` | AsyncStorage value adopted into `cache/store-btcmap-store.json`; old row removed. Unreadable row dropped | `T/fileCacheStorage.test.ts:89@HEAD`, “takes over the row an earlier release wrote, and frees it”; `:101`, unreadable Android row |
| E8+ | `routstr-store`: API key/balance/chat/sessions; bare before E12, index-scoped E12–E14, pubkey-scoped E15+ | `stores/routstrStore.ts:392@6d67b2ead`; `:394@59a27ff7a`; `shared/stores/profile/routstrStore.ts:363@28bf7713a` | `P/routstrStore.ts:1487@HEAD`; `L/routstr/securePersistence.ts:68@HEAD` | Credentials copied/verified in secure vault, plaintext cleared; v0/v1→v3 issuer/prompt/provider migrations. **Bare pre-profile installs and oversized old sessions are unsafe**, below | `T/routstrSecurePersistence.test.ts:70@HEAD`, secure-copy case; `T/routstrStorePersistResilience.test.ts:155@HEAD`, one-session legacy case. **NO TEST for failures below** |
| E10+ | `scan-history-store`: full entries including raw/processed/type/source/date; transactionId added E11 | `stores/scanHistoryStore.ts:166@8d56486bf`; `:194@99eb79aaa` | `P/scanHistoryStore.ts:106@HEAD`, `:200@HEAD` | Normal entries read; processed field omitted from new projection. An entry whose `raw` or `processed` holds private-key text has that text blanked once per profile (`L/migrations/dataMigrations.ts`), the entry kept. **Over 500 entries or raw over 16,384 chars rejects whole history**; preservation copy before overwrite | **NO TEST for upgrading oversized released history** |
| E10+ | `transaction-location-store`: `{locations}` | `stores/transactionLocationStore.ts:91@99eb79aaa` | `P/transactionLocationStore.ts:80@HEAD`; `L/migrations/dataMigrations.ts:140@HEAD` | Read/scoped rename; locations imported into annotations | `T/dataMigrations.test.ts:54@HEAD`, “imports all four released side-data stores into annotation keys” |
| E12+ | `profile-store`: activeAccountIndex/profiles; E14+ Coco completion flags | `stores/profileStore.ts:119@59a27ff7a`; `:138@a838d5bc3` | `G/profileStore.ts:288@HEAD`, migration `:141@HEAD` | v0/v1→2 strips `cocoMigrationComplete`; preserves account rows; invalid active index repaired | `T/profileStorePersistResilience.test.ts:29@HEAD`, unknown-source case. **NO TEST for importing Redux-only profiles** |
| E12+ | `mint-distribution-store`: `{distributions}` | `stores/mintDistributionStore.ts:505@59a27ff7a` | `P/mintDistributionStore.ts:470@HEAD` | Index rename, identity migration/schema merge | **NO TEST for complete released fixtures** |
| E12+ | `search-history-store`: `{recentSearches}` | `stores/searchHistoryStore.ts:136@59a27ff7a` | `P/searchHistoryStore.ts:102@HEAD` | Index rename, identity migration; bounded schema can reject old oversized fields | **NO TEST for complete released fixtures** |
| E12+ | `swap-transactions-store`: `{groups,quoteIdToGroup}` | `stores/swapTransactionsStore.ts:261@59a27ff7a` | `P/swapTransactionsStore.ts:303@HEAD`; `L/migrations/dataMigrations.ts:150@HEAD` | Read/scoped rename; swap links imported into annotations | `T/dataMigrations.test.ts:54@HEAD`; `T/swapTransactionsStorePersistResilience.test.ts:39@HEAD`, enum-resilience case |
| E13+ | `npc-mint-store`: mintUrls map/lastSyncedAt; later scalar mintUrl | `stores/npcMintStore.ts:122@c998c51cf` | `P/npcMintStore.ts:102@HEAD`, migration `:49@HEAD` | v0/v1→2 selects first nonempty URL; old sync timestamp dropped | **NO TEST for all released maps** |
| E14+ | `nostr-social-store`: contact/follow state, likes/reposts/optimistic maps; later engagement map | `stores/nostrSocialStore.ts:320@a838d5bc3` | `P/nostrSocialStore.ts:710@HEAD` | Index rename; v0/v1→2 folds engagement maps; later fields default | `T/nostrSocialStoreMigrate.test.ts:12@HEAD`, “folds the three legacy parallel maps into engagementByEventId” |
| E15+ | `global-migrations-completed`: array of IDs | `shared/lib/migrations/globalMigrations.ts:93@19388f0e3` | `L/migrations/globalMigrations.ts:348@HEAD` | Known IDs skipped; absent/unparseable marker replays migrations; throwing read stops startup | `T/globalMigrationsRunner.test.ts:138@HEAD`, marker-read failure; `:216`, interrupted released launch |
| E15+ | `profile-transition-in-progress`: `{startedAt}` | `shared/lib/profile/profileSessionOrchestrator.ts:43@19388f0e3` | `L/profile/profileTransition.ts:78@HEAD` | Removed on startup, best effort | **NO TEST identified for released-marker upgrade** |
| E16+ | `wallet-lifecycle`: seedCreatedAt/restoreStatus/lastRestoreAt; later error/backup fields | `shared/stores/global/walletLifecycleStore.ts:52@28bf7713a` | `G/walletLifecycleStore.ts:78@HEAD`; `L/migrations/globalMigrations.ts:288@HEAD` | Existing record read; missing/default lifecycle stamped if onboarding seen; pending restore decisions preserved; a record that is not JSON is copied to `wallet-lifecycle:unreadable` and replaced by an undecided one, so the restore gate asks | `T/lifecycleStampMigration.test.ts:32@HEAD`, no-record upgrader; `:50`, restore-state cases |
| E16+ | `wallpaper-store`: catalog/albums/downloaded metadata/timestamp | `shared/stores/global/wallpaperStore.ts:271@28bf7713a` | `G/wallpaperStore.ts:298@HEAD` | Read; local URIs reconstructed against current document directory; integrity verification scheduled | **NO TEST identified for every historical catalog shape** |
| E16+ | `theme-store`: album/unitWallpapers/mode | `shared/stores/profile/themeStore.ts:208@28bf7713a` | `P/themeStore.ts:62@HEAD` | **v0/v1 overwritten with defaults**, intentionally; v2 retained | `T/themeStoreMigrate.test.ts:12@HEAD`, “discards prior album, unit wallpapers, and mode from a v1 blob” |
| E16–E17 | `split-bill-transactions-store`: groups/quoteIdToSplitBill, participant invoices/status | `shared/stores/profile/splitBillTransactionsStore.ts:55@28bf7713a`, `:409@28bf7713a` | No reader/import in `L/migrations/dataMigrations.ts:40@HEAD` | Ignored, left on disk | **NO TEST** |
| E16+ | `transaction-distribution-store`: `{distributions}` | `shared/stores/profile/transactionDistributionStore.ts:146@28bf7713a` | `P/transactionDistributionStore.ts:141@HEAD`; `L/migrations/dataMigrations.ts:130@HEAD` | Read; imported into annotations | `T/dataMigrations.test.ts:54@HEAD` |
| E17+ | BLE `bitchat-dm-messages-store`: `{byPeer}` | `features/bitchat/stores/bitchatDmMessages.ts:191@88fad9741` | `app/features/bitchat/stores/bitchatDmMessages.ts:270@HEAD` | Read; own sending/sent messages demoted to failed/app_restart | **NO historical upgrade test identified** |
| E17+ | `nostr-metadata-cache`: `{byPubkey}` | `shared/stores/global/nostrMetadataCache.ts:224@88fad9741` | `G/nostrMetadataCache.ts:128@HEAD` | Same pubkey scope; schema merge | **NO historical upgrade test identified** |
| E17+ | `send-reachability-store`: `{byTransactionId}` | `shared/stores/profile/sendReachabilityStore.ts:89@4203ea8ec` | `P/sendReachabilityStore.ts:104@HEAD` | Same scoped key/read | **NO historical upgrade test identified** |
| E17+ | NIP04/NIP17 positive/negative caches: `nip04-cache:v1:<pubkey>`, `nip04-cache-neg:v1:<pubkey>`, `nip17-unwrap-cache:v1:<pubkey>`, `nip17-unwrap-cache-neg:v1:<pubkey>` | `shared/lib/nostr/nip04Cache.ts:5@88fad9741`; `shared/lib/nostr/giftWrapCache.ts:6@88fad9741` | `L/cache/createPubkeyScopedCache.ts:186@HEAD` | Read lazily; valid entries adopted, invalid entries ignored; later flush replaces cache snapshot | **NO complete historical-fixture test identified** |
| E17+ | Whitenoise `whitenoise:<accountIndex>:<namespace>:<key>`; namespaces group-state, key-package, invite-received/unread/seen, inbox-cursor, history, dm-index; `{v:1,d}`, byte/bigint tags | `features/whitenoise/storage/namespaces.ts:8@88fad9741`, `:24@88fad9741`; `features/whitenoise/storage/asyncStorageBackend.ts:59@88fad9741` | `app/features/whitenoise/storage/asyncStorageBackend.ts:98@HEAD`; `:150@HEAD` | Version-1 envelope read as is. Bare/pre-envelope or malformed values return null and remain until later writes | **NO every-namespace release-upgrade test identified** |
| E18+ | `mint-metadata-store`: `{byMintUrl,legacyMigrated}` | `shared/stores/global/mintMetadataStore.ts:365@4203ea8ec` | `G/mintMetadataStore.ts:394@HEAD` | Same bare key/schema; legacy import skipped once flagged complete | `T/mintMetadataStore.test.ts:65@HEAD` |
| E18+ | `mempool-address-cache`: `{byAddress}` | `shared/stores/global/mempoolAddressCache.ts:97@4203ea8ec` | `G/mempoolAddressCache.ts:108@HEAD` | Same bare key/schema | **NO historical fixture test identified** |
| E18+ | `data-migration-store`: `{level}` | `shared/stores/profile/dataMigrationStore.ts:41@4203ea8ec` | `P/dataMigrationStore.ts:40@HEAD`; `L/migrations/dataMigrations.ts:53@HEAD` | Level 0 runs side-data import; level ≥1 skips it. Level 1 runs a second step once per profile: private-key text (`nsec`, `nostrconnect://`, `bunker://`) saved by 0.1.0 to 0.1.3 in `scan-history-store` and `transaction-annotation-store` is blanked, token text is left, and the level is recorded as 2 only once the saved blobs read back without it (owner's decision, 2026-12-03) | `T/dataMigrations.test.ts:135@HEAD`, waits for durable annotations; `:182`, rejected-write case |
| E18+ | `transaction-annotation-store`: `{annotations}` | `shared/stores/profile/transactionAnnotationStore.ts:54@4203ea8ec` | `P/transactionAnnotationStore.ts:54@HEAD` | Same key; migration fills missing fields, existing annotations win. The import no longer copies key or token text; a `scanRaw` holding private-key text is dropped, and a record 0.1.1 keyed by that text (`raw:<text>`) moves to `raw:<sha256>` | `T/dataMigrations.test.ts:99@HEAD`, fill-gaps case |
| E18+ | `own-content-store`: `{byId}` | `shared/stores/profile/ownContentStore.ts:175@4203ea8ec` | `P/ownContentStore.ts:181@HEAD` | Read; pending publishes persisted as recoverable local entries | **NO historical fixture test identified** |
| E18+ | `owned-media-store`: `{byBlob}` | `shared/stores/profile/ownedMediaStore.ts:156@4203ea8ec` | `P/ownedMediaStore.ts:172@HEAD` | Same key/schema | **NO historical fixture test identified** |
| E18+ | `recent-people-store`: `{entries}` | `shared/stores/profile/recentPeopleStore.ts:77@4203ea8ec` | `P/recentPeopleStore.ts:160@HEAD` | Same key/schema | **NO historical fixture test identified** |
| E18+ | `nut-drop-redeem-queue`: `{byTokenHash}` | `shared/stores/profile/nutDropRedeemQueueStore.ts:213@4203ea8ec` | `P/nutDropRedeemQueueStore.ts:281@HEAD` | Same key/schema; rejected blob preservation applies | **NO every released pending-token fixture test identified** |
| E18+ | `feed-ignore-store`; `notification-policy-store` | `app/features/feed/stores/ignoreStore.ts:177@148ebd085`; `app/features/feed/stores/notificationPolicyStore.ts:70@HEAD` | Same files `:180@HEAD`, `:70@HEAD` | Scoped schema merge; policy/block/filter state retained when valid | **NO complete historical fixture test identified** |
| E18+ | `nip46-connections-store`: apps; `nip46-activity-store`: entries, version 1 | `features/nostrSigner/data/nip46ConnectionsStore.ts:650@4203ea8ec`; `nip46ActivityStore.ts:149@4203ea8ec` | `P/nip46ConnectionsStore.ts@HEAD`; `P/nip46ActivityStore.ts@HEAD`, inert since Remote Login's removal (ADR 0035): same names, scoped keys and schemas, nothing writes them | Same scoped keys/schema; activity older than 30 days dropped on load | `T/legacyNip46Stores.test.ts@HEAD`; E18/E19 release fixtures |
| E18+ | SecureStore `nip46_bunker_secrets_<pubkey>`; pairing credential array | `features/nostrSigner/lib/bunkerSecrets.ts:33@4203ea8ec`, `:68@4203ea8ec` | `L/profile/legacyNip46Cleanup.ts@HEAD`: not read; deleted by profile removal and by Delete account (it was never in the secure key index) | Not read; wiped with the account | `T/deleteAccountLegacyNip46.test.ts@HEAD`, `T/removeProfile.test.ts@HEAD` |
| E18+ | AsyncStorage `nip46-pending-pairing` | `features/nostrSigner/lib/pairingIntentStorage.ts:22@4203ea8ec`, `:76@4203ea8ec` | `L/profile/legacyNip46Cleanup.ts@HEAD`: not read; removed once per run at startup | Not read; removed | `T/deleteAccountLegacyNip46.test.ts@HEAD` |
| E18+ | `npc_since:profile:<pubkey>`: timestamp string | `shared/lib/cashu/npc.ts:57@4203ea8ec` | `L/cashu/npc.ts:102@HEAD`, `:127@HEAD` | Read as number; absent/nonfinite defaults to 0 | **NO historical cursor fixture test identified** |
| E19+ | `relay-metadata-store`: `{byRelayUrl}` | `app/shared/stores/global/relayMetadataStore.ts:123@148ebd085` | `G/relayMetadataStore.ts:126@HEAD` | Same bare key/schema | **NO historical fixture test identified** |
| E18+ | `nostr-media-server-store`: `{server}`; `nostr-relay-list-store`: entries/timestamp/published/source | `shared/lib/nostr/media/mediaServerStore.ts:42@4203ea8ec`; `shared/lib/nostr/outbox/relayListStore.ts:113@4203ea8ec` | `L/nostr/media/mediaServerStore.ts:63@HEAD`; `L/nostr/outbox/relayListStore.ts:120@HEAD` | Same scoped keys/schema | `T/mediaServerStore.test.ts:131@HEAD`, “preserves legacy persisted URLs without tightening the hydration schema”; **NO complete relay-list upgrade test identified** |

Files and HEAD-only additions:

| Epoch | Item | Released shape evidence | HEAD reader | Outcome | Test |
|---|---|---|---|---|---|
| E1–E6 | `document/vpn_<hash>.conf` | `app/VpnShare.tsx:18@957eed9ea`; `app/vpn.tsx:119@a09fe2d54` | No reader found in HEAD migration/store/file searches | Ignored, left on disk | **NO TEST** |
| E16+ | `document/wallpapers/<theme>.png`; staging/backup files in later implementations | `shared/lib/wallpaperStorage.ts:11@28bf7713a` | `L/wallpaperStorage.ts:185@HEAD`, `:194@HEAD` | Canonical files reused; store URIs reconstructed; orphan cleanup is a separate operation | **NO real filesystem-upgrade test run** |
| E18+ | `document/sovran-logs/log.txt`, `log.prev.txt`; cache `sovran-log-export.txt` | `shared/lib/loggerFile.ts:75@4203ea8ec`, `:221@4203ea8ec` | `L/loggerFile.ts:35@HEAD`, `:221@HEAD` | Existing logs reused/rotated when logging runs; export overwritten on export | **NO upgrade test identified** |
| E19+ | Native-harness document files: clipboard, mint-fault rules/ledger, state mirror | `app/shared/lib/e2e/clipboard/io.ts:86@148ebd085`; `mintFaults/io.ts:57@148ebd085`; `stateMirror.ts:128@148ebd085` | Corresponding HEAD readers remain: `clipboard/io.ts:110@HEAD`; `mintFaults/io.ts:104@HEAD`; `stateMirror.ts:82@HEAD` | Harness-only state; read/rewritten when enabled | **NO release-upgrade test identified** |
| E20 | New global stores: `cta-store`/dismissed, `mint-testnut-store`/byMintUrl | `G/ctaStore.ts:56@HEAD`; `G/mintTestnutStore.ts:116@HEAD` | Same | Absent on old releases; starts defaults | **NO old value to migrate** |
| E20 | New profile stores: `ai-provider-directory-store`, `dm-last-message-store`, `own-profile-metadata-store`, `vertex-budget-store` | `P/aiProviderDirectoryStore.ts:110@HEAD`; `P/dmLastMessageStore.ts:63@HEAD`; `P/ownProfileMetadataStore.ts:118@HEAD`; `P/vertexBudgetStore.ts:55@HEAD` | Same | Absent on inspected releases; defaults/new writes | **NO old value to migrate** |
| E20 | Persisted query caches: `mint-changes-cache`, `mint-discover-cache`, `own-profile-stats-cache`; `{byKey}`, bare host-scoped keys | `app/features/mint/data/mintChangesCache.ts:19@HEAD`; `mintDiscoverCache.ts:19@HEAD`; `L/profile/ownProfileStatsStore.ts:16@HEAD` | `L/cache/createQueryCacheStore.ts:238@HEAD` | New caches; invalid blobs may be replaced | **NO old value to migrate** |
| E20 | `ui.settledHeaderHeight.v1` | `app/shared/ui/composed/settledHeaderHeight.ts:29@HEAD` | Same file `:45@HEAD` | New UI cache | **NO old value to migrate** |
| E20 | Secure vault `routstr_v1_<pubkey>_<sha256(name)>_manifest`, chunks `<prefix>_<slot>_<index>`; manifest version 1 | `L/persist/secureVaultManifest.ts:6@HEAD`, `:13@HEAD`, `:18@HEAD` | `L/persist/secureVault.ts:25@HEAD` | New secure representation; verified committed generation read | `T/routstrSecureVault.test.ts:24@HEAD`, large-token round trip; `:32`, failed replacement |
| E20 | Routstr SDK `routstr-sdk:<key>:profile:<pubkey>`; sensitive keys `api_keys`, `child_keys`, `xcashu_tokens`, `cached_receive_tokens` | `L/routstr/sdk/driver.ts:14@HEAD` | Same file `:45@HEAD` | Sensitive plaintext copied to verified vault then removed; nonsensitive values remain AsyncStorage | `T/routstrSecurePersistence.test.ts:136@HEAD`, captured-owner case |
| E20 | Secure `nearby-payment-journal`: version 1 inbound/outbound intent | `app/features/nearPay/lib/nearbyPaymentStorage.ts:2@HEAD`; `nearbyPayments.ts:83@HEAD` | `nearbyPayments.ts:92@HEAD` | New vault; malformed journal throws rather than resetting | **NO old value to migrate** |
| E21 | New global store `legacy-ecash-store`: `groups`, `quotes`, `rowRemoved`; version 1. Outcome of claiming the redux-era ecash; amounts and hashes of proof secrets, never proofs. Also the first code that removes `persist:SOVRAN` | `app/shared/stores/global/legacyEcashStore.ts@HEAD` | `app/shared/lib/cashu/legacyEcashClaim.ts@HEAD` | Absent on every release; starts empty. A lost or rejected blob reopens every group, which asks the mints again and cannot double-claim | **NO old value to migrate** (ADR 32) |

The following HEAD query names are **not durable**: search-posts, feed-page, notification-followers-page, notifications-page, mint-reviews, dm-conversations, dm-thread and profile-search; their declarations specify `persist:false`. Evidence: respective files under `app/features/*/data`, including `searchPostsCache.ts:20@HEAD`, `feedCache.ts:19@HEAD`, `mintReviewsCache.ts:18@HEAD`, `dmSnapshotCaches.ts:20@HEAD`, `:33@HEAD`, and `profileSearchCache.ts:17@HEAD`.

SecureStore options were unchanged at the JavaScript level: iOS `requireAuthentication:false`, Android `{}`; **no explicit `keychainService` or accessibility setting found**. Evidence: `helper/secureStorage.ts:12@bab1c891f`, `:35@bab1c891f`; `shared/lib/nostr/secureStorage.ts:29@19388f0e3`; `L/nostr/secureStorage.ts:55@HEAD`. Native continuity remains unproven across SecureStore major changes: `package.json:112@957eed9ea` (`^14.0.0`), `package.json:80@bab1c891f` (`~15.0.7`), `package.json:115@88fad9741` (`~55.0.8`), `app/package.json:147@HEAD` (`~56.0.4`).

## Wallet storage and seed derivation

The present-day chain from the recovery phrase to every stored and used value, with the invariants
the app checks between them, is in [derivation.md](derivation.md). This section is the history.

Derivation notation:

- **D32:** root phrase → BIP39 seed, empty passphrase → `m/44'/129372'/0'/i'/0/0` → raw 32-byte child private key supplied to Cashu. `helper/cashu/wallet.ts:35–59@957eed9ea`.
- **D64:** same child key → entropy-to-mnemonic → BIP39 seed, empty passphrase, 64 bytes. `helper/cashu/wallet.ts:39–45@1138cf435`; `app/shared/lib/nostr/keyDerivation.ts:66–89@HEAD`.
- **I64:** imported-account branch uses `m/44'/129372'/0'/i'/1/0`, with the imported pubkey mapped into the account index. `shared/lib/nostr/keyDerivation.ts:116–131@19388f0e3`; `app/shared/lib/nostr/keyDerivation.ts:123–146@HEAD`.

| Epoch; representative revision | Proof storage / database names | Resolved libraries | Seed |
|---|---|---|---|
| 0.0.1–0.0.12 build 3; `957eed9ea`, `f599f03bd` | Redux persisted in AsyncStorage; later source shows per-profile, per-mint proofs and counters, persistence key `SOVRAN`. `helper/redux/cashu/reducer.ts:24–34@a09fe2d54`; `helper/redux/store/index.ts:353–361@a09fe2d54` | cashu-ts **2.2.2**, no Coco. `yarn.lock:1262–1264@957eed9ea` | **D32**, including `helper/cashu/wallet.ts:36–40@f599f03bd` |
| 0.0.12 build 10–0.0.24; `1138cf435`, `a09fe2d54` | Same Redux proof/counter storage. `helper/redux/cashu/reducer.ts:73–78@a09fe2d54` | cashu-ts **2.2.2**. `yarn.lock:892–894@a09fe2d54` | **D64**; later stored separately as profile `nut13`. `helper/cashu/wallet.ts:66–72@a09fe2d54`; `helper/redux/store/index.ts:241–267@a09fe2d54` |
| 0.0.45; `bab1c891f` | Coco SQLite **`coco.db`**; importer gathers Redux profiles into that manager. `helper/coco/manager.ts:84–86@bab1c891f`; `helper/coco/migration.ts:104–118@bab1c891f` | coco-cashu-core **1.0.0-rc10**, SQLite **0.6.0**, cashu-ts **2.7.2**. `yarn.lock:4549–4558,843–845@bab1c891f` | D64; fallback explicitly profile 0. `helper/coco/manager.ts:92–108@bab1c891f` |
| 0.0.51 builds 1/3; `3d34a34bd` | Coco singleton-era storage | Manifest requests **rc.25**, lock resolves core/SQLite **1.0.0-rc11**; cashu-ts **2.7.2**. `package.json:69–70@3d34a34bd`; `package-lock.json:7057–7070,1737–1739@3d34a34bd` | D64 singleton-era derivation |
| 0.0.51 builds 4–9; `3502127d2` | Coco singleton-era storage | core/SQLite **1.1.2-rc.30**; app cashu-ts **2.7.2**, nested **2.8.1**. `package-lock.json:7057–7073,7176–7178,1737@3502127d2` | D64 |
| 0.0.52–0.0.56; `99eb79aaa` | Singleton-era importer still processes all profiles; imports mints, proofs, counters only. `helper/coco/migration.ts:19–41@99eb79aaa` | core/SQLite **1.1.2-rc.34**, app cashu-ts **2.7.2**, nested **2.8.1**. `package-lock.json:7424–7440,7543–7545,1736@99eb79aaa` | D64 |
| 0.0.58–0.0.61; `59a27ff7a`, `a838d5bc3` | **`coco.db`** for 0, **`coco-i.db`** otherwise; importer scoped to account index. `helper/coco/manager.ts:49–55,100–130@59a27ff7a`; `helper/coco/migration.ts:14–60@59a27ff7a` | core/SQLite **1.1.2-rc.47**, cashu-ts **3.3.0**. `package-lock.json:7934–7936,7998–8000,1644–1646@59a27ff7a` | Indexed D64. `helper/coco/manager.ts:121–130@59a27ff7a` |
| 0.0.62–0.0.63; `19388f0e3`, `28bf7713a` | Same account-indexed filenames. `shared/lib/cashu/manager.ts:85,143@19388f0e3`; `:86,148@28bf7713a` | `@cashu/coco-core` / expo-sqlite **1.0.0-rc.0**, cashu-ts **3.5.0**. `package-lock.json:1870,1923,1975@19388f0e3`; `bun.lock:400–404@28bf7713a` | D64 / I64. `shared/lib/nostr/keyDerivation.ts:54–77,116–131@19388f0e3` |
| 0.1.0; `88fad9741` | Same filenames. `shared/lib/cashu/manager.ts:96,148@88fad9741` | Coco packages **1.0.0**, cashu-ts **3.5.0**. `bun.lock:408–412@88fad9741` | D64 / I64. `shared/lib/nostr/keyDerivation.ts:65–88,127–142@88fad9741` |
| 0.1.1; `4203ea8ec` | Same filenames. `shared/lib/cashu/manager.ts:132,212@4203ea8ec` | Coco packages **1.0.1**, cashu-ts **3.5.0**. `bun.lock:399–403@4203ea8ec` | Same derivation. `shared/lib/nostr/keyDerivation.ts:65–88,127–142@4203ea8ec` |
| 0.1.2–HEAD; `148ebd085`, `d9ad12c4b`, `HEAD` | Same filenames; opens existing DB and initializes repositories. `app/shared/lib/cashu/manager.ts:682–706,737–741@HEAD` | Coco packages **2.0.0**, cashu-ts **5.0.0-rc.4**. `bun.lock:439–443@148ebd085`; `bun.lock:459–463@HEAD` | D64 / I64; seed cache checked against mnemonic hash and account index. `app/shared/lib/cashu/manager.ts:749–768@HEAD` |

**Every Coco version that shipped.** The table above gives one representative revision per epoch, so it skips
versions that only some builds of a release carried. This is the full list, one row per database in
`app/__tests__/cocoDatabases/manifest.json`, each of which `cocoDatabaseUpgrade.test.ts` opens with the
candidate's Coco. `cocoVersionsDocumented.test.ts` fails when a database is added there and not here.

| Storage package and version | Core | Releases |
| --- | --- | --- |
| `coco-cashu-expo-sqlite` 0.6.0 | 1.0.0-rc10 | 0.0.45 (build 25) |
| `coco-cashu-expo-sqlite` 1.0.0-rc11 | 1.0.0-rc11 | 0.0.45 (build 1), 0.0.50, 0.0.51 (first builds) |
| `coco-cashu-expo-sqlite` 1.1.2-rc.30 | 1.1.2-rc.30 | 0.0.51 |
| `coco-cashu-expo-sqlite` 1.1.2-rc.32 | 1.1.2-rc.32 | 0.0.51 (builds 19 to 21) |
| `coco-cashu-expo-sqlite` 1.1.2-rc.34 | 1.1.2-rc.34 | 0.0.51 (last builds), 0.0.52, 0.0.53, 0.0.54, 0.0.55, 0.0.56 (before build 31) |
| `coco-cashu-expo-sqlite` 1.1.2-rc.47 | 1.1.2-rc.47 | 0.0.56 (builds 31 to 43), 0.0.57, 0.0.58, 0.0.60, 0.0.61 |
| `@cashu/coco-expo-sqlite` 1.0.0-rc.0 | 1.0.0-rc.0 | 0.0.62, 0.0.63 (builds before 2026-04-28) |
| `@cashu/coco-expo-sqlite` 1.0.0-rc.5 | 1.0.0-rc.5 | 0.0.63 (builds from 2026-04-28, inferred) |
| `@cashu/coco-expo-sqlite` 1.0.0 | 1.0.0 | 0.1.0 |
| `@cashu/coco-expo-sqlite` 1.0.1 | 1.0.1 | 0.1.1 |
| `@cashu/coco-expo-sqlite` 2.0.0 | 2.0.0 | 0.1.2, 0.1.3 |
| `@cashu/coco-expo-sqlite` 0.0.0-nightly-20261120132306-58abfae | 0.0.0-nightly-20261120132306-58abfae | 0.1.4 (unreleased) |
| `@cashu/coco-expo-sqlite` 0.0.0-nightly-20261201121507-540cb2f | 0.0.0-nightly-20261201121507-540cb2f | 0.1.4 (unreleased) |

**Manifest/lock discrepancy:** the early 0.0.51 manifest and committed lock disagree. The table reports the lock resolution, not proof of the library bundled in a released binary.

**Nostr cache:** 0.0.58–0.0.61 still used one database, **`nostr`**, rather than `nostr-i`. Account-indexed names appear by 0.0.62 and persist at HEAD. `providers/NostrNDKProvider.tsx:8@59a27ff7a`; `:9@a838d5bc3`; `shared/providers/NostrNDKProvider.tsx:32@19388f0e3`; `app/shared/providers/NostrNDKProvider.tsx:156–165@HEAD`.

## Corrections and additions, 2026-11-10

Found by a survey of `main` at `e5d70b590` (latest release still 0.1.3). The tables above are left as written on
2026-10-10; where they disagree with this section, this section is right. The surveys are in
`.surgery/pass-1/surveys/`.

**Cells that say "NO TEST".** The release fixtures were built after this map. Every persisted store a release wrote is
now held by a fixture from its first epoch with a fact read back after the upgrade (`T/releaseFixtures.test.ts`), so
those cells are stale for the store rows. What still has no test is listed in the rows below and in F198.

**Cells that are wrong now.**

| Row | What is true now |
| --- | --- |
| `nip46-pending-pairing` | Not read. Since `67e38b085` the pairing intent was kept in SecureStore under `nip46_pending_pairing`. Remote Login is removed (ADR 0035): both rows are removed once per run at startup and never handed out (`L/profile/legacyNip46Cleanup.ts`, `T/deleteAccountLegacyNip46.test.ts`) |
| Redux rows (E1–E14), "No reader", "Ignored, left on disk" | The phrase in the row is adopted (`L/nostr/reduxEraRoot.ts`), its ecash is claimed and the row is then removed (`L/cashu/legacyEcashClaim.ts`, ADR 32) |
| `legacy-ecash-store`, "E21" | There is no E21. The store is unreleased and is held by the E20 fixture |
| Query caches, "E20" | `own-profile-stats-cache` was written from 0.1.1 and `mint-changes-cache` from 0.1.2; only `mint-discover-cache` is new |
| `send-reachability-store` "E17+" with evidence at 0.1.1; `npc_since` "E18+" | Both are in 0.1.0 (E17) |
| `migrations_complete` (bare) | No writer was found in any epoch; the constant remains for deletion only |

**Rows that were missing.**

| Epoch | Item | Released shape evidence | Reader at `e5d70b590` | Outcome | Test |
| --- | --- | --- | --- | --- | --- |
| E19+ | `SQLite/coco*.db.pre-v2`, `-wal`, `-shm`: a copy of the wallet database made once before Coco 2 migrates it; holds spendable proofs | `app/shared/lib/cashu/manager.ts:146@d9ad12c4b` | `L/cashu/manager.ts`, `runPreInitSafetyRails` | Written once; an existing copy is skipped, whole or not: one that 0.1.2 or 0.1.3 left half-copied is never replaced (owner's decision, 2026-12-03); nothing restores from it automatically | `T/cocoBackupLifecycle.test.ts`; `T/cocoDatabaseUpgrade.test.ts`, "keeps a copy of a pre-v2 database"; `T/cocoPreV2BackupFailure.test.ts` |
| unreleased | `SQLite/coco*.db.pre-v2.partial`: the main file of that copy while it is being written; holds spendable proofs. Renamed to `.pre-v2` once whole, so it is on disk only during a copy or after one that was cut off | none | `L/cashu/manager.ts`, `runPreInitSafetyRails` | Written over by the next copy; removed with its account and by Delete All; listed apart from live databases in the storage list | `T/cocoPreV2BackupFailure.test.ts`; `T/removeProfile.test.ts` |
| unreleased | `SQLite/coco*.db.pre-v2-wal.unfinished`, `.pre-v2-shm.unfinished`: a journal copy left by a backup that was cut off, moved aside when the next backup starts so it is not replayed over the new copy; may hold spendable proofs | none | `L/cashu/manager.ts`, `runPreInitSafetyRails` | Never deleted or written over by a backup (owner's decision, 2026-12-03): when the name is already taken, the next free numbered suffix is used (e.g. `.unfinished.1`). Removed with its account and by Delete All; listed with the backups in the storage list | `T/cocoPreV2BackupFailure.test.ts`; `T/cocoBackupLifecycle.test.ts`; `T/removeProfile.test.ts`; `T/storageInventoryBackups.test.ts` |
| unreleased | Account-owned secure vault named `index-to-pubkey-damaged:<store>` | Absent in E01–E20 | `L/migrations/globalMigrations.ts` and `L/migrations/legacyStoreKeys.ts` | A pending migration saves and verifies the malformed destination before restoring a legacy row. A different existing archive blocks replacement. Profile removal checks the vault for recoverable data, and confirmed Delete All can enumerate it. | `T/globalMigrationsRunner.test.ts` |
| unreleased | `sovran_nostr_request_sends` in the paying account’s existing `SQLite/coco.db` or `coco-<i>.db` | Absent in E01–E20 | `app/shared/platform/nostrRequestLink.ts`, created on the first Nostr payment check | Stores one SHA-256 digest of recipient pubkey plus case-sensitive bill ID, or recipient plus canonical code for a request without an ID, the latest Coco send ID, single-use bit and relay acceptance bit. A conditional write commits before token creation. Old databases open normally. No historical backfill. Account deletion and database export follow the wallet file. | `T/nostrRequestRestart.test.ts`, F311 |
| unreleased | `cache/coco-export.db` (iOS and legacy Android), `cache/coco-export-<128-bit random hex>.db` (fresh per Android share): the developer-mode export of the wallet database, one self-contained file; holds spendable proofs | none | `L/cashu/manager.ts`, `exportDatabase` | iOS: removed when sharing finishes. Android: left until the next export or Delete All, because the share call returns before the chosen app has read the file | `T/cocoDatabaseExport.test.ts`; `T/cocoBackupLifecycle.test.ts` |
| E17+ | iOS keychain `sovran_<sha256(scope)>_noiseStaticKey`, `…_ed25519SigningKey`, service `<service>.sovran.<hash>`: BitChat identity, derived from the account key | `app/modules/bitchat-module/ios/ProfileScopedBitchatKeychain.swift:21@d9ad12c4b` | Same file, unchanged | Matching bytes kept; otherwise written again from the account key | **NO TEST** on a device (F198) |
| E17+ | Android encrypted preferences `sovran_<hash>_bitchat_identity`, `sovran_<hash>_bitchat_crypto_secure` | `app/modules/bitchat-module/android/…/BitchatIdentityInstaller.kt:90@d9ad12c4b` | Same file, unchanged | A file the system reports corrupt is deleted and made again | **NO TEST** on a device (F198) |
| E17+ | BitChat peer summaries: iOS UserDefaults `bitchat.dmPeerSummaries.<scope>`; Android preferences `sovran_<hash>_bitchat_dm_summaries`. `{peerID,nickname,lastTimestamp}`, no version | `BitChatBLEBridge.swift:178@d9ad12c4b` | `BitChatBLEBridge.swift:190`; `BitChatBLEBridge.kt:579` | Read as written; unreadable means empty | **NO TEST** (F198) |
| E17+ | BitChat vendor storage (favorites, fingerprints, seen-message caches) | Vendor submodules are not in this checkout | Unknown | **Not inventoried** | **NO TEST** (F198) |
| unreleased | `profile-store` rows gain `walletDatabaseCreated`, `walletPhraseFingerprint`; `swap-transactions-store` groups gain `mintOperationId` | none | `G/profileStore.ts:131`, `:134`; `P/swapTransactionsStore.ts:162` | Optional; absent on every released row | E20 fixture facts; `T/walletDatabaseLost.test.ts`, `T/profileWalletPhraseFingerprint.test.ts` |
| unreleased | `mint-history-store:profile:<pubkey>`: `{byMintUrl}`, per mint one canonical NUT-06 baseline, check bookkeeping and at most 20 invertible RFC 6902 revisions; 64 mints, ~1 MB row budget (ADR 0036) | none | `P/mintHistoryStore.ts` | New profile store; absent on every release, starts empty. Writer holds every bound; reader tolerant per mint and per revision | `T/mintHistoryStore.test.ts`; E20 fixture fact |
| unreleased | `settings-store` gains `enabledMintAuditors` (opt-in auditor allowlist); `mint-metadata-store` rows gain `auditObservations` (per-source auditor readings) | none | `G/settingsStore.ts`; `G/mintMetadataStore.ts`; `L/cashu/auditors/observation.ts` | Optional, tolerant (`.catch`); absent on every released row; a bad reading costs that reading only | E20 fixture facts; `T/settingsStorePersistResilience.test.ts`; `T/mintMetadataAuditObservations.test.ts` |
| unreleased | `mint-changes-cache`: retired nagg changelog, kept declared and inert | E19 fixture row | `F/mint/data/mintChangesCache.ts` | Same name, shape and key; nothing reads or writes it | `T/mintChangesCacheInert.test.ts` |
| unreleased | `<name>:unreadable[:profile:<pubkey>]`: the bytes of a store its reader rejected | none | `L/persist/preserveUnreadable.ts:26` | Written before defaults are saved; nothing reads it back (F72) | `T/persistUnreadableGuard.test.ts`; `T/releasedWriterBounds.test.ts` |
| unreleased | `<name>:unreadable:2[:profile:<pubkey>]`: a second rejected blob, when the first copy holds other bytes | none | `L/persist/preserveUnreadable.ts:26` | Written once, like the first; with both taken the store's save is refused. Removed with its account and by Delete All | `T/persistUnreadableGuard.test.ts`; `T/nutDropRedeemQueueRecovery.test.ts`; `T/removeProfile.test.ts` |
| unreleased | `document/e2e/runner.json`: test-runner connection note | none | `L/loggerRunnerLink.ts:23` | Harness only | none needed |

**The Nostr cache.** `SQLite/nostr`, `nostr-<i>` is owned by `@nostr-dev-kit/ndk-mobile` (0.2.2 since 0.0.58), which
keeps its own `PRAGMA user_version`. `T/persistenceSurface.test.ts` now pins that library's version. No test opens an
old cache file.

**Limits that a release's own writer could exceed.** Nine stores load as defaults when one saved value is over the
reader's limit, in 0.1.0 to 0.1.3 and today: `T/releasedWriterBounds.test.ts`, F191, F192. The redeem queue now reads
every token a release saved, and merges back a queue an earlier build set aside (`T/nutDropRedeemQueueRecovery.test.ts`).

**What 0.1.3 and this build do not read of each other's messages** is in `.surgery/pass-1/surveys/wire-formats.md`:
F193 (a 0.1.3 payment to a re-encoded Nostr payment request after a restart), F199 (Nut Drop).
Tokens 0.1.3 copied as an emoji now paste.
