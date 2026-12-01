# Native page testability inventory

## Current inventory

Page IDs come from the screenshot registry. Route aliases are files relative to `app/app`. A row can include several entry points, such as a flow screen and its history view. Rows marked **Non-route surface** are registry entries without a route file. Layouts and the native deep-link rewriter support navigation. [Page registry](https://github.com/SovranBitcoin/Sovran/blob/main/app/e2e/schema/pages.ts) · [Route aliases](https://github.com/SovranBitcoin/Sovran/blob/main/app/e2e/schema/page-routes.ts) · [Navigation ADR](https://github.com/SovranBitcoin/Sovran/blob/main/app/docs/adr/0041-four-flow-stacks-and-root-routes.md)

The briefs draw on the Sovran cleanup audit's core, send/receive, and mint/settings page briefs and the current route implementations. Run `bun run --cwd app e2e:test` to check that the rows, aliases and smoke plan match the code.

The design-system pages and the root CTA preview are available in development builds. Their 18 route files redirect to Settings in production. Swap routing remains a Developer setting in production.

| Page | Route aliases | Content and actions |
| --- | --- | --- |
| `settings-design-system-headers` | `(settings-flow)/design-system-headers.tsx` | Header samples for gradients, identity morphs, sticky tabs and long titles. Scroll the examples to inspect the transitions. |
| `secure-locked` | Non-route surface | Boot gate for locked key storage. Retry after unlocking the device, recover from a phrase or confirm a fresh start. |
| `profile-keys-error` | Non-route surface | Boot gate for an unavailable profile key. Retry, re-import the matching Nostr key or recover from the account's phrase. |
| `splash` | Non-route surface | Launch artwork while the app starts. This surface has no controls. |
| `terms` | Non-route surface | Terms and legal acceptance gate. Read and acknowledge the terms, then continue to Privacy. |
| `privacy` | Non-route surface | Privacy review in the legal gate. Read and acknowledge the policy, confirm acceptance or go back to Terms. |
| `onboarding-carousel` | Non-route surface | Intro cards with illustrations and wallet explanations. Go forward or back, get started, or open recovery phrase entry. |
| `wallet` | `(drawer)/(tabs)/index/index.tsx` | Balance by unit, mint, pending funds and recent activity. Open Send, Receive, Scan, mint selection, history or the account switcher. |
| `drawer` | Non-route surface | Account switcher with identities and balances. Select an account, add one or import one. |
| `receive` | `(receive-flow)/receive.tsx` | Receive method hub. Choose how to receive funds or paste a code to resolve it. |
| `receive-qr` | `(receive-flow)/qrDisplay.tsx` | Standing receive codes and their QR images. Switch available rails, copy a code, or manage the receiving mint and Cashu options. |
| `receive-amount` | `(receive-flow)/amount.tsx` | Keypad for a fixed amount to receive, with unit and mint context. Enter an amount, pick a mint and continue to the request. |
| `lightning-receive` | `(receive-flow)/lightningReceive.tsx`<br>`lightningReceive.tsx` | Fixed-amount Lightning invoice with QR and payment status. Copy or share the invoice, inspect details or revisit the receipt from history. |
| `receive-token` | `(receive-flow)/receiveToken.tsx`<br>`receiveToken.tsx` | Incoming ecash preview with amount, mint and redemption status. Redeem, inspect the mint if prompted or view receipt details. |
| `send` | `(send-flow)/send.tsx` | Send method hub with destination input and available routes. Choose a method, paste a destination or open the scanner when offered. |
| `send-amount` | `(send-flow)/amount.tsx` | Keypad with amount, unit and available funds. Enter an amount, change mint, or choose held notes when offered, then continue. |
| `send-token` | `(send-flow)/sendToken.tsx`<br>`sendToken.tsx` | Outgoing ecash QR and delivery state. Copy or share the token, check status or reclaim an unredeemed send when available. |
| `lightning-send` | `(send-flow)/lightningSend.tsx`<br>`lightningSend.tsx` | Lightning payment preview or receipt with amount, fees and status. Select a mint during preview, pay, cancel or inspect details as available. |
| `cta` | `cta.tsx` | A contextual prompt with copy and actions for its topic, such as starting a wallet backup. Use the offered action or dismiss. |
| `backup-intro` | `backup-intro.tsx` | Explanation of why to back up the wallet. Show recovery words or defer the backup. |
| `backup-words` | `backup-words.tsx` | Ordered recovery phrase for offline recording. Mark the words as written down to begin verification. |
| `backup-verify` | `backup-verify.tsx` | Word choices for selected positions in the recovery phrase. Pick the matching words or return to review the phrase. |
| `backup-done` | `backup-done.tsx` | Backup confirmation. Tap Done to leave the journey. |
| `mint-select` | `(receive-flow)/mintSelect.tsx`<br>`(send-flow)/mintSelect.tsx` | Mints with balances and availability for the active payment or rail. Pick a mint, inspect one or open Add Mint. |
| `mint-add` | `(mint-flow)/add.tsx` | Discoverable mints and manual URL entry. Search or enter a URL, select mints and add them to the wallet. |
| `mint-info` | `(mint-flow)/info.tsx` | Mint identity, capabilities, fees and reputation. Inspect reviews or update history, copy the URL or manage trust as offered. |
| `mint-reviews` | `(mint-flow)/reviews.tsx` | Mint ratings and review entries. Browse reviews and open a reviewer's profile. |
| `mint-history` | `(mint-flow)/history.tsx` | Dated changes to the mint's advertised info. Read changed fields, refresh or retry loading. |
| `profile` | `profile.tsx` | Nostr identity with avatar, name, bio and public identifiers. Open Share or the available profile actions. |
| `details` | `details.tsx` | Facts about the selected payment in a detail sheet. Read the fields and close the sheet. |
| `picker` | `picker.tsx` | Titled sheet of choices for the caller. Select an option or dismiss the sheet. |
| `emoji-picker` | `emojiPicker.tsx` | Searchable emoji grid. Choose an emoji to copy a token with that variant. |
| `note-picker` | `notes.tsx` | Held ecash grouped by denomination. Select notes and use the selection for the send. |
| `camera` | `(receive-flow)/camera.tsx`<br>`camera.tsx` | QR camera with permission and scan feedback. Grant access, scan a code, or use paste or image import where offered. |
| `search` | `(drawer)/(tabs)/search/index.tsx` | Search across people, mints and places. Enter a query, switch result categories and open a result. |
| `settings` | `(drawer)/(tabs)/settings/index.tsx`<br>`(settings-flow)/index.tsx` | Settings hub with profile, wallet, appearance and app options. Change available preferences or open a settings page. The flow alias redirects to the tab. |
| `image-viewer` | Non-route surface | Registry entry for a fullscreen media overlay. No standalone Expo route is registered. |
| `theme-preview` | `preview.tsx` | Per-unit wallpaper previews. Open a unit's wallpaper picker or the album gallery, then apply or discard the draft. |
| `gallery` | `gallery.tsx` | Wallpaper albums grouped by topic. Choose an album for the draft or open a credited creator's profile. |
| `transactions` | `transactions.tsx` | Wallet activity list with transaction status. Open a row, filter history or manage pending sends. |
| `balance-split` | `(mint-flow)/distribution.tsx` | Balances distributed across mints. Adjust the target shares and review a rebalance plan. |
| `rebalance-plan` | `(mint-flow)/rebalancePlan.tsx` | Proposed mint-to-mint transfers and progress. Run the plan and open swap details. |
| `swap` | `swap.tsx` | Grouped transfer details with source and destination legs. Open available leg details. |
| `ai-request` | `aiRequest.tsx` | Grouped AI request charges with individual payments. Open available payment details. |
| `restore-gate` | Non-route surface | Wallet restore prompt with mint list and recovery status. Swipe to start and follow the recovery progress. |
| `recovery-complete` | Non-route surface | Restore results and recovered amounts. Tap Continue to enter the wallet. |
| `map` | `map.tsx` | Bitcoin merchant map with markers and location controls. Browse locations and open a merchant. |
| `bitchat-dm` | `bitchatDM.tsx` | Direct BitChat conversation with messages and a composer. Enter a message and send over the active transport. |
| `bitchat-network` | `bitchatNetwork.tsx` | Nearby Bluetooth mesh peers and connection status. Inspect peers and open an available conversation. |
| `geohash-chat` | `geohashChat.tsx` | Location-channel chat with a message list and composer. Choose a channel and send a message. |
| `map-detail` | `detail.tsx` | Merchant address, accepted payment methods and contact details. Use an available phone, email or web link. |
| `near-pay` | `(send-flow)/nearPay.tsx` | Nut Drop radar for nearby peers. Select a peer to start an ecash send or open the peer list. |
| `near-pay-peers` | `(send-flow)/nearPayPeers.tsx` | List of nearby peers. Pick a recipient to continue with a Nut Drop payment. |
| `not-found` | `+not-found.tsx` | Unknown-route message. Return to the wallet. |
| `onchain-receive` | `(receive-flow)/onchainReceive.tsx`<br>`onchainReceive.tsx` | Fixed-amount onchain address and QR with deposit or confirmation status. Copy or share the request, inspect details or open the explorer when available. |
| `onchain-send` | `(send-flow)/onchainSend.tsx`<br>`onchainSend.tsx` | Onchain payment preview or receipt with fee and confirmation status. Pay or cancel the preview, inspect details or open the explorer when available. |
| `payment-request` | `(receive-flow)/paymentRequest.tsx`<br>`(send-flow)/paymentRequest.tsx`<br>`paymentRequest.tsx` | **Pay** at `(send-flow)/paymentRequest.tsx`. Review the recipient's Cashu request, funding mint and delivery method, then confirm or cancel.<br>**Create or view** at `(receive-flow)/paymentRequest.tsx` and `paymentRequest.tsx`. The receive flow creates the single-use request after amount entry. View its QR and claim status, copy or customize it, or reopen it from history at the root alias. |
| `profile-share` | `share.tsx` | QR and text for a public key or Lightning address. Switch identifiers when tabs are available, or copy the displayed value. |
| `receive-message-ecash` | `(receive-flow)/messageEcash.tsx` | Unclaimed ecash received in messages for one mint. Open a token or use Receive all. |
| `receive-rails` | `(receive-flow)/railList.tsx` | Saved payment requests, onchain addresses or BOLT12 offers for the selected rail. Copy a reusable code, open a linked transaction or retry loading. |
| `settings-delete` | `(settings-flow)/delete.tsx` | Warnings about deleting profiles and wallet data. Cancel or swipe to confirm deletion. |
| `settings-design-system` | `(settings-flow)/design-system.tsx` | Catalog of developer previews. Open component families, sample screens, prompts or the live Send and Receive flows. |
| `settings-design-system-empty-states` | `(settings-flow)/design-system-empty-states.tsx` | Collection of empty-state layouts. Scroll the samples to inspect their copy and illustrations. |
| `settings-design-system-fade-stress` | `(settings-flow)/design-system-fade-stress.tsx` | Grid of tiles that remount to exercise fades. Toggle automatic remounting or simulated jank. |
| `settings-design-system-foundations` | `(settings-flow)/design-system-foundations.tsx` | Typography, buttons, badges, rows and sheet chrome. Browse examples and try the controls provided by the samples. |
| `settings-design-system-loading` | `(settings-flow)/design-system-loading.tsx` | Loading indicator in idle, working and result states. Lock a phase or result, or toggle the automatic cycle. |
| `settings-design-system-screens` | `(settings-flow)/design-system-screens.tsx` | Sample entry points for payment details, profiles and mint pages. Pick a sample to open the corresponding app screen. |
| `settings-design-system-prompts` | `(settings-flow)/design-system-prompts.tsx` | Catalog of contextual prompts, onboarding and blocking screens. Select an entry to preview it. |
| `settings-design-system-prompt` | `(settings-flow)/design-system-prompt.tsx`<br>`cta-sample.tsx` | A selected prompt on sample data. Inspect or close the preview. The root CTA sample alias accepts CTA samples only. |
| `settings-design-system-variations` | `(settings-flow)/design-system-variations.tsx` | Payment timeline and transaction row variants. Switch subjects, variants or fixture and wallet history views. |
| `settings-design-system-segmented` | `(settings-flow)/design-system-segmented.tsx` | Segmented progress and transfer step examples. Pick a segment count, step or reset the sample, or enable automatic progress. |
| `settings-design-system-skeleton-crossfade` | `(settings-flow)/design-system-skeleton-crossfade.tsx` | Skeleton-to-content and image fade samples. Toggle the displayed state or enable the automatic cycle. |
| `settings-design-system-timeline` | `(settings-flow)/design-system-timeline.tsx` | Payment timelines on fixture data. Pick a scenario, step or replay it, or open the matrix. |
| `settings-design-system-timeline-matrix` | `(settings-flow)/design-system-timeline-matrix.tsx` | Timeline cards across payment fixture states. Choose a flow and toggle every frame or disagreements only. |
| `settings-design-system-wallet-controls` | `(settings-flow)/design-system-wallet-controls.tsx` | Wallet components such as amount entry, keypad, segments and banners. Try the sample controls and copyable values. |
| `settings-design-system-ui-kit` | `(settings-flow)/design-system-ui-kit.tsx` | Core components in different states and text sizes. Browse the specimens and exercise interactive examples. |
| `settings-design-system-scrubber` | `(settings-flow)/design-system-scrubber.tsx` | Transition samples held at a chosen frame. Use the sliders or fixed stops per transition or for all of them. |
| `settings-keyring` | `(settings-flow)/keyring.tsx` | Wallet P2PK keys and preferences. Generate or import a key, copy a public key or show its QR. |
| `settings-network` | `(settings-flow)/network.tsx` | Relay and network health information. Inspect relay status and change the available network options. |
| `settings-privacy` | `(settings-flow)/privacy.tsx` | Privacy policy text available from Settings. Read the policy and return to Settings. |
| `settings-profile` | `(settings-flow)/profile.tsx` | Account identity and backup options. Open Edit Profile or start recovery-phrase backup. |
| `settings-edit-profile` | `(settings-flow)/edit-profile.tsx` | Editable Nostr profile fields and image. Change profile information and save or go back. |
| `settings-recovery` | `(settings-flow)/recovery.tsx` | Wallet restore options with per-mint progress and results. Swipe to restore, retry on failure or close when finished. |
| `settings-routing` | `(settings-flow)/routing.tsx` | Developer settings for swap routing and limits. Adjust the exposed options and sliders. |
| `settings-storage` | `(settings-flow)/storage.tsx` | Developer inventory of stored data and logs. Refresh, toggle file logging, export diagnostics or clear logs. |
| `settings-terms` | `(settings-flow)/terms.tsx` | Terms of use available from Settings. Read the terms and return to Settings. |
| `theme-background` | `background.tsx` | Wallpaper grid for the selected unit. Switch albums and pick a wallpaper for the draft. |
| `transaction-filters` | `filters.tsx` | History filters for direction, type, status, source and mint. Set or clear filters for the transaction list. |

## Current smoke plan

The visual-parity runner plans direct navigation and screenshots for the following screens on iOS and Android, in light and dark appearances. `bun run --cwd app e2e:parity -- --plan` prints the plan without opening a device. These entries specify intended captures. Interaction results, including payment completion and gestures, need separate evidence. [Runner](https://github.com/SovranBitcoin/Sovran/blob/main/app/e2e/smoke.mjs) · [Run instructions](https://github.com/SovranBitcoin/Sovran/blob/main/app/e2e/README.md)

| Page | Smoke URL |
| --- | --- |
| `wallet` | `sovran://` |
| `receive` | `sovran://receive` |
| `send` | `sovran://send` |
| `mint-add` | `sovran://add` |
| `search` | `sovran://search` |
| `transactions` | `sovran://transactions` |
| `settings` | `sovran://settings` |

## Historical scenarios

The retired harness catalog listed authored iPhone and Android screenshot journeys for older app versions. Its scenario names and gaps describe authoring at that time. The catalog includes screens and aliases that have since changed or been removed. [Archived scenario table](https://github.com/SovranBitcoin/Sovran/blob/0431e98950a080f1ad276d67569f618e4e1d614e/docs/testing-page-testability.md)

## Native run evidence

This inventory records no native run against the current routes. For a run, record the platform, device or simulator model and OS, app revision/build, and captured artifacts. Record a functional pass only for interactions with an observed result. The smoke runner writes screenshots and a parity report under `app/e2e/.artifacts`.

The checked-in press manifest records older iOS captures with run and build provenance. Its published captures carry `functionalResult: not-established`. [Press screenshot manifest](https://github.com/SovranBitcoin/Sovran/blob/main/press/screenshots/manifest.json)
