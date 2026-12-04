# Durable, profile-bound Routstr recovery

Date: 2026-09-24
Status: Accepted; funded native verification outstanding.

Supersedes the storage, automatic failover and unconditional recovery claims in
[Pay Routstr per request](2026-09-24-routstr-pay-per-request.md).

Amended 2026-12-03 (owner decision): a plain copy and a secure copy that hold
different credentials are never joined automatically. The load still refuses,
the recovery screen then shows a Fix, and only that tap joins them: every
credential and recovery token of both is kept, each under the provider its own
copy records. The secure copy records no provider for its live credential, so
that one becomes a recovery record under the provider a record already names
for it, or under none, and is sent nowhere. A record only one copy marks as
collected stays to be asked again. The secure copy is written and verified
before the plain copy is cleared.

## Decision

Pay-per-request reduces hosted balances; it does not eliminate money in flight.
A request token remains bearer payment material until settlement is known.
Credentials and recovery tokens belong in profile-bound secure storage. Migrate
legacy plaintext only after a verified secure write, preserve conflicting or
unreadable records, and refuse dispatch when recovery cannot be saved.

The secure vault uses two chunked slots and a manifest registered for account
deletion. The old generation remains readable until the new generation commits.
Only sensitive state enters the vault, so ordinary chat updates do not rewrite
payment secrets. Recovery records cannot be evicted merely to meet a count cap.

Every request owns its original profile, provider and wallet manager. It journals
the token before handing it to the SDK for network dispatch. A late token from
an old profile is saved for that profile, but cannot be sent after a scope change.
The SDK receives only the selected provider's catalog and its canonical URL.
It cannot pay a different provider as an automatic fallback.

SDK token removal is accepted only after successful receipt for that request.
Recovery sweeps make one pass over retained records, without SDK retry timers
or retry-count eviction. Refund failures remain unresolved. A refund 404 can
attempt receipt of the original token; the mint decides whether it is spendable.
Legacy account credentials are sent only to their recorded issuing provider.
Unknown ownership, authentication errors and unfamiliar success responses do
not establish a zero balance. Provider changes archive the old credential.

Chat has a 30-second connection deadline and a 60-second inactivity deadline.
Each stream chunk resets inactivity; there is no fixed total response limit.
Timeouts release the UI but do not declare the payment failed or erase recovery.

## Evidence and limits

Vault tests cover interrupted writes, unreadable storage, plaintext retention,
profile separation and deletion. Payment tests cover delayed persistence,
write failure, profile switches and unsuccessful change receipt. A probe of
the installed SDK established that failed network recovery stops retrying,
while some structured provider errors can still trigger another payment.
This is why provider confinement is required; a blanket claim that every
network error causes duplicate payment would be incorrect.

These checks use synthetic tokens and network responses. They do not prove
live mint recovery, keychain behavior on devices, incremental native streaming
or provider availability. Records without a confirmed settlement may remain
until a future explicit reconciliation mechanism resolves them.
