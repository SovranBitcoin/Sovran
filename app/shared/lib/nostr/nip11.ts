/**
 * The NIP-11 relay information document, as `relayMetadataStore` saved it.
 */
import { z } from 'zod';

// Tolerant per the persisted-schema invariant: the parsed document is stored
// verbatim in `relayMetadataStore`, so every field is `.optional().catch()` —
// one malformed field drops that field, never the whole document (and never,
// on rehydrate, the whole store).
const RelayLimitationSchema = z.looseObject({
  max_content_length: z.number().optional().catch(undefined),
  max_message_length: z.number().optional().catch(undefined),
  max_subscriptions: z.number().optional().catch(undefined),
  max_filters: z.number().optional().catch(undefined),
  max_limit: z.number().optional().catch(undefined),
  auth_required: z.boolean().optional().catch(undefined),
  payment_required: z.boolean().optional().catch(undefined),
  restricted_writes: z.boolean().optional().catch(undefined),
});

// `icon` may be an https URL or an inline data: URI (buzz ships a base64 PNG);
// the 64KB cap keeps a hostile relay from persisting megabytes into
// AsyncStorage. `pubkey`/`contact` are `.nullable()` because relays send
// explicit `null` (NIP-11 permits it; buzz does).
export const RelayInformationSchema = z.looseObject({
  name: z.string().max(256).optional().catch(undefined),
  description: z.string().max(4096).optional().catch(undefined),
  pubkey: z.string().max(128).nullable().optional().catch(undefined),
  contact: z.string().max(256).nullable().optional().catch(undefined),
  software: z.string().max(512).optional().catch(undefined),
  version: z.string().max(64).optional().catch(undefined),
  icon: z.string().max(65_536).optional().catch(undefined),
  supported_nips: z.array(z.number().int()).max(256).optional().catch(undefined),
  supported_extensions: z.array(z.string().max(64)).max(64).optional().catch(undefined),
  limitation: RelayLimitationSchema.optional().catch(undefined),
});

export type RelayInformation = z.infer<typeof RelayInformationSchema>;
