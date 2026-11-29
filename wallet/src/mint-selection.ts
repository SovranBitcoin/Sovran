// ---------------------------------------------------------------------------
// Mint Selection
//
// Given allowed mints, balances, and a preferred mint, determines which
// mint to use. Returns one of: a single selected mint, a list of valid
// mints requiring user choice, or a "no valid mint" signal.
// ---------------------------------------------------------------------------

import { localizeReason } from "./formatting/locales";
import { logger } from "./logger";
import { accountMintUrls } from "./mint-capabilities";
import type {
  WalletContext,
  MintSelectionResult,
  MintCandidate,
} from "./types";

/** Rank eligible mints without mutating the caller's order or fetching metadata. */
export function rankMintCandidates(
  candidates: readonly MintCandidate[],
  { preferredMints = [], amount, unitBalances, canPayLocally }: {
    preferredMints?: readonly string[];
    amount: number;
    /** Balances for the terminal's single requested unit. */
    unitBalances: Record<string, number>;
    /**
     * Whether the mint's proofs already compose the amount exactly. A tap
     * has a few seconds before the terminal gives up: a mint that needs no
     * swap answers in the time a network round trip alone would take, so
     * among funded mints it goes first.
     */
    canPayLocally?: (mintUrl: string) => boolean;
  },
): MintCandidate[] {
  const preferred = new Set(preferredMints);
  const balance = (candidate: MintCandidate) => unitBalances[candidate.mintUrl] ?? 0;
  const local = (candidate: MintCandidate) => Number(canPayLocally?.(candidate.mintUrl) ?? false);
  return [...candidates].sort((a, b) =>
    Number(preferred.has(b.mintUrl)) - Number(preferred.has(a.mintUrl)) ||
    Number(balance(b) >= amount) - Number(balance(a) >= amount) ||
    local(b) - local(a) ||
    balance(b) - balance(a)
  );
}

interface MintSelectionConfig {
  /** Mints allowed by the payment request. Empty/undefined = any trusted mint. */
  allowedMints?: string[];
  preferredMints?: string[];
  /** Minimum balance required (e.g. from payment request amount). */
  minAmount?: number;
  /** Strategy when multiple mints qualify. Defaults to 'highestBalance'. */
  strategy?: "highestBalance" | "preferredFirst";
}

export function getValidMintCandidates(
  ctx: WalletContext,
  config: MintSelectionConfig = {},
): MintCandidate[] {
  const { allowedMints, minAmount, strategy = "highestBalance" } = config;

  // The active account's mints only. A mint across the testnut split is not
  // a candidate for any flow, funded or not; its balance reading zero from
  // here is not what keeps it out.
  let candidates: MintCandidate[] = accountMintUrls(ctx)
    .map((mintUrl) => ({
      mintUrl,
      balance: ctx.mintBalances[mintUrl] ?? 0,
    }))
    .filter((candidate) => candidate.balance > 0);

  if (allowedMints && allowedMints.length > 0) {
    const allowedSet = new Set(allowedMints);
    candidates = candidates.filter((candidate) =>
      allowedSet.has(candidate.mintUrl),
    );
  }

  if (minAmount != null && minAmount > 0) {
    candidates = candidates.filter(
      (candidate) => candidate.balance >= minAmount,
    );
  }

  if (strategy === "highestBalance") {
    candidates.sort((a, b) => b.balance - a.balance);
  }

  if (config.preferredMints?.length) {
    const preferred = new Set(config.preferredMints);
    candidates = candidates.map((candidate) =>
      preferred.has(candidate.mintUrl)
        ? candidate
        : {
            ...candidate,
            reason: localizeReason("MINT_NOT_PREFERRED"),
          },
    );
    candidates.sort(
      (a, b) =>
        Number(preferred.has(b.mintUrl)) - Number(preferred.has(a.mintUrl)),
    );
  }

  return candidates;
}

/**
 * Select a mint based on wallet context and constraints.
 *
 * Logic:
 * 1. Filter trusted mints to those with balance > 0
 * 2. If allowedMints is set, further filter to intersection
 * 3. If minAmount is set, further filter to mints with sufficient balance
 * 4. Sort by strategy
 * 5. If preferred mint is in the valid set, select it
 * 6. If exactly one valid mint, auto-select
 * 7. If multiple, return selectionNeeded
 * 8. If none, return noValidMint
 */
export function selectMint(
  ctx: WalletContext,
  config: MintSelectionConfig = {},
  locale: string = "en",
): MintSelectionResult {
  const { allowedMints } = config;
  const candidates = getValidMintCandidates(ctx, config);

  if (candidates.length === 0) {
    let code: string;
    if (allowedMints && allowedMints.length > 0) {
      const anyTrusted = allowedMints.some((m) =>
        ctx.trustedMintUrls.includes(m),
      );
      code = !anyTrusted
        ? "NO_ALLOWED_MINT_TRUSTED"
        : "INSUFFICIENT_BALANCE_ALLOWED";
    } else {
      code = "NO_MINT_SUFFICIENT_BALANCE";
    }
    const result = {
      type: "noValidMint" as const,
      reason: localizeReason(code, locale)!,
    };
    logger.warn("mintSelection.select.noValidMint", {
      code,
      allowedMintCount: allowedMints?.length ?? 0,
      trustedMintCount: ctx.trustedMintUrls.length,
    });
    return result;
  }

  // Preferred mint gets priority when it's in the valid set
  if (
    ctx.preferredMintUrl &&
    (!config.preferredMints?.length ||
      config.preferredMints.includes(ctx.preferredMintUrl) ||
      !candidates.some((c) => config.preferredMints?.includes(c.mintUrl)))
  ) {
    const preferred = candidates.find(
      (c) => c.mintUrl === ctx.preferredMintUrl,
    );
    if (preferred) {
      return {
        type: "selected",
        mintUrl: preferred.mintUrl,
        balance: preferred.balance,
      } as const;
    }
  }

  if (candidates.length === 1) {
    return {
      type: "selected",
      mintUrl: candidates[0].mintUrl,
      balance: candidates[0].balance,
    } as const;
  }

  return { type: "selectionNeeded" as const, validMints: candidates };
}

/**
 * Pick a single mint from an already-filtered candidate set, honoring the
 * user's preferred mint.
 *
 * Unlike {@link selectMint}, this operates on a caller-supplied candidate list
 * (e.g. the method-aware, full-amount melt candidates) rather than deriving one
 * from balances alone, so it stays method-aware: the caller has already
 * narrowed to mints that support the operation and can cover the amount.
 *
 * Returns the preferred mint when it is among the candidates, otherwise the
 * one the user picked last (`recent`, newest first), otherwise the
 * highest-balance candidate. Returns `undefined` for an empty list.
 */
export function pickPreferredCandidate(
  candidates: MintCandidate[],
  preferredMintUrl?: string,
  recent: readonly string[] = [],
): MintCandidate | undefined {
  if (candidates.length === 0) return undefined;
  for (const mintUrl of [preferredMintUrl, ...recent]) {
    const preferred = candidates.find((c) => c.mintUrl === mintUrl);
    if (preferred) return preferred;
  }
  return candidates.reduce((best, c) => (c.balance > best.balance ? c : best));
}

/**
 * Resolve the mint to preselect when entering a send amount screen.
 *
 * The explicit mint (from context) or the user's preferred mint wins when it
 * holds a balance. When it is empty, fall back to the balance-aware pick so
 * the amount screen opens on a mint that can actually fund the send:
 * preferred-if-funded, otherwise the highest-balance funded mint. When no
 * mint holds any balance, return the original candidate unchanged so the
 * NO_VALID_MINT error at amount commit keeps its current shape.
 */
export function preselectMintForSend(
  explicitMintUrl: string | undefined,
  ctx: WalletContext,
): string | undefined {
  const candidate = explicitMintUrl ?? ctx.preferredMintUrl;
  if (candidate && (ctx.mintBalances[candidate] ?? 0) > 0) return candidate;
  const funded = pickPreferredCandidate(
    getValidMintCandidates(ctx),
    ctx.preferredMintUrl,
    ctx.recentMintUrls,
  );
  return funded?.mintUrl ?? candidate;
}
