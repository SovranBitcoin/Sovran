import { z } from 'zod';

import { tolerantRecord } from '@/shared/lib/persist/tolerant';

/**
 * The AI model lineup's ids and saved shape. The AI tab that derived and
 * showed it is gone; `routstrStore` still reads a lineup saved by 0.1.x, so
 * its schema stays here under the released shape.
 */

/**
 * Compact per-model pricing subset persisted with the lineup. `image` is the
 * per-image fee some vision models charge.
 */
const LineupPricingSchema = z.object({
  prompt: z.number().nullable().catch(null),
  completion: z.number().nullable().catch(null),
  request: z.number().nullable().catch(null),
  image: z.number().nullable().catch(null),
  max_cost: z.number().nullable().catch(null),
});

const LineupEntrySchema = z.object({
  modelId: z.string().max(256),
  /** Catalog `name` with the `Provider:` prefix stripped. */
  displayName: z.string().max(256),
  contextLength: z.number().int().nonnegative().catch(0),
  created: z.number().int().nonnegative().catch(0),
  /** Model accepts image input — gates the composer's image attach. */
  visionInput: z.boolean().catch(false),
  satsPricing: LineupPricingSchema,
  /**
   * Model's completion-token ceiling (`top_provider.max_completion_tokens`),
   * used to clamp the `max_tokens` sent with each request below the model's
   * own limit. Additive + tolerant: absent on lineups persisted before this
   * field existed, in which case the send path uses the default clamp.
   */
  maxCompletionTokens: z.number().int().positive().nullable().catch(null).optional(),
  /**
   * The node's id for the upstream account serving this model
   * (`openrouter`, `tinfoil`, …). Models sharing one are a single failure
   * domain: a node whose credit with one upstream is exhausted answers 402
   * for every model behind it while its catalog, wallet and other upstreams
   * stay healthy — so retrying a sibling from the same upstream only pays to
   * be refused again. Additive + optional: absent on lineups persisted before
   * this field existed and on nodes too old to report it, in which case the
   * send path simply cannot narrow and behaves as it did.
   */
  upstreamId: z.string().max(64).nullable().catch(null).optional(),
  /**
   * True when this entry was substituted from the persisted last-known
   * lineup because a successful fetch returned zero qualifying models for
   * its provider. Rendered as a "last known" annotation; the id may be
   * dead on the API, which the send-path candidate chain absorbs.
   */
  lastKnown: z.boolean().optional(),
});

const ProviderLineupSchema = z.object({
  auto: LineupEntrySchema.nullable().catch(null),
  pro: LineupEntrySchema.nullable().catch(null),
  max: LineupEntrySchema.nullable().catch(null),
});

/**
 * Keyed by vendor id rather than by four fixed keys.
 *
 * Read-compatible with every blob written under the old fixed shape — those
 * were `{openai, claude, grok, google}`, which is a record of exactly this
 * value type — so this widens the schema without touching a byte of persisted
 * data. `tolerantRecord`, so one malformed vendor costs that vendor rather
 * than the whole `routstr-store` blob.
 */
const AiLineupSchema = tolerantRecord(z.string().max(64), ProviderLineupSchema);

/**
 * Persisted last-known lineup snapshot — the offline fallback that keeps
 * the model menu functional when the catalog fetch fails. Compact by
 * construction (≤12 entries), tolerant per field so one malformed value
 * can never fail the parse and take the whole `routstr-store` blob (which
 * holds the apiKey and sessions) down with it.
 */
export const PersistedLineupSchema = z.object({
  derivedAt: z.number().int().nonnegative().catch(0),
  nodeBaseUrl: z.string().max(512).nullable().optional().catch(null),
  lineup: AiLineupSchema,
});
export type PersistedLineup = z.infer<typeof PersistedLineupSchema>;
