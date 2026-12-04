import { useCallback, useEffect, useRef, useState } from "react";

import type { Manager } from "@cashu/coco-core";

import { failureText, type FailureText } from "../errors";
import { logger } from "../logger";
import {
  ensureStandingPaymentRequest,
  peekStandingPaymentRequest,
  rotateStandingPaymentRequest,
  standingPaymentRequestKey,
  type StandingPaymentRequest,
  type StandingPaymentRequestInput,
} from "../payment-request-receive";
import type { ReusableQuoteIdentityStore } from "../quotes/reusable";
import { useColadaManager } from "./ColadaProvider";
import { useLatestRef } from "./useLatestRef";

export interface UseStandingPaymentRequestResult {
  request: StandingPaymentRequest | null;
  isLoading: boolean;
  /** Why the last load failed; `authored` says whether the message can be shown as is. */
  error: FailureText | null;
  /** Mint a fresh request (new request id), then cancel the one it replaces.
   *  When that fails the current request stays live and `error` says why. */
  rotate: () => Promise<void>;
}

type StandingOutcome =
  | { ok: true; request: StandingPaymentRequest }
  | { ok: false; failure: FailureText };

/**
 * Resolve (or, with `wantFresh`, rotate then resolve) the standing request.
 * Module scope on purpose: the React Compiler cannot lower a `try` that has a
 * `finally`, or one whose body holds a ternary — both of which this had — so
 * leaving it inline in the effect is what made the hook uncompilable.
 */
async function resolveStandingRequest(
  manager: Manager,
  requestInput: StandingPaymentRequestInput,
  identityStore: ReusableQuoteIdentityStore,
  wantFresh: boolean,
): Promise<StandingOutcome> {
  try {
    const request = wantFresh
      ? await rotateStandingPaymentRequest(manager, requestInput, identityStore)
      : await ensureStandingPaymentRequest(
          manager,
          requestInput,
          identityStore,
        );
    return { ok: true, request };
  } catch (err) {
    const failure = failureText(err, String(err));
    logger.warn("creq.standing.ensure_failed", {
      unit: requestInput.unit,
      error: failure.message,
    });
    return { ok: false, failure };
  }
}

/** The explicit user-driven rotation, with its own log line. */
async function rotateStandingRequest(
  manager: Manager,
  requestInput: StandingPaymentRequestInput,
  identityStore: ReusableQuoteIdentityStore,
): Promise<StandingOutcome> {
  try {
    const request = await rotateStandingPaymentRequest(
      manager,
      requestInput,
      identityStore,
    );
    return { ok: true, request };
  } catch (err) {
    const failure = failureText(err, String(err));
    logger.warn("creq.standing.rotate_failed", {
      unit: requestInput.unit,
      error: failure.message,
    });
    return { ok: false, failure };
  }
}

/**
 * React binding for the standing NUT-18 payment request (the Cashu receive
 * rail): resolves the ONE active reusable request recorded in the identity
 * store, mirrors useReusableMintQuote's shape, and re-resolves when an
 * external rotation lands in the store.
 */
export function useStandingPaymentRequest(
  input: StandingPaymentRequestInput | null,
  identityStore: ReusableQuoteIdentityStore,
  options?: {
    /** Mint a FRESH request on first resolve for this (unit, mints) input —
     *  cancels the recorded op and creates a new id, so every visit hands
     *  out a new request. Subsequent re-resolves (event-driven) reuse it. */
    freshOnMount?: boolean;
  },
): UseStandingPaymentRequestResult {
  const freshOnMount = options?.freshOnMount ?? false;
  const freshDoneForRef = useRef<string | null>(null);
  const manager = useColadaManager();
  // Seed from the last resolved value (per-manager cache) so re-mounts render
  // synchronously; the effect revalidates and swaps in place. EXCEPT with
  // freshOnMount: the cached request is exactly what the pending rotation is
  // about to retire — seeding it would flash (and let consumers copy/encode)
  // a request that is already doomed. Fresh consumers load until the fresh
  // request lands.
  const [request, setRequest] = useState<StandingPaymentRequest | null>(() =>
    input && !freshOnMount ? peekStandingPaymentRequest(manager, input) : null,
  );
  const [isLoading, setIsLoading] = useState(!!input && !request);
  const [error, setError] = useState<FailureText | null>(null);
  const [generation, setGeneration] = useState(0);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Written in useInsertionEffect rather than in render: a ref write in the
  // render body switches the React Compiler off for the whole hook. Every read
  // is from an effect, an async continuation, or an identity-store
  // subscription — all of which run after insertion effects.
  const identityStoreRef = useLatestRef(identityStore);
  const operationIdRef = useLatestRef<string | null>(
    request?.operationId ?? null,
  );

  const unit = input?.unit ?? null;
  const purpose = input?.purpose;
  // Mint list identity: order-stable join so a re-render with the same mints
  // doesn't re-resolve, while trust changes do.
  const mintsKey = input ? input.mints.join("|") : null;
  const mintsRef = useLatestRef<string[]>(input?.mints ?? []);
  const lockP2pkPubkey = input?.lockP2pkPubkey;
  const mintsPreferred = input?.mintsPreferred;
  // Display-mint identity: like the lock, a change only re-ENCODEs the same
  // operation (never rotates), so it triggers the effect but stays out of
  // the fresh key.
  const displayMintsKey = input?.displayMints?.join("|");
  const displayMintsRef = useLatestRef<string[] | undefined>(
    input?.displayMints,
  );

  useEffect(() => {
    if (!unit || mintsKey === null) {
      setRequest(null);
      setIsLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    // Lock and display-mint changes only re-ENCODE the same operation, so
    // they are excluded from the fresh key — toggling P2PK or a mint never
    // rotates.
    const inputKey = `${unit}|${mintsKey}`;
    const wantFresh = freshOnMount && freshDoneForRef.current !== inputKey;
    // Cached seeds revalidate silently (stale-while-revalidate); show a
    // loading state when there is nothing to render OR when the cached
    // value is about to be rotated away (fresh pending — never show it).
    if (wantFresh) {
      setRequest(null);
      setIsLoading(true);
    } else if (
      !peekStandingPaymentRequest(manager, {
        unit,
        purpose,
        mints: mintsRef.current,
        lockP2pkPubkey,
        mintsPreferred,
        displayMints: displayMintsRef.current,
      })
    ) {
      setIsLoading(true);
    }
    setError(null);
    void (async () => {
      if (wantFresh) freshDoneForRef.current = inputKey;
      const outcome = await resolveStandingRequest(
        manager,
        {
          unit,
          purpose,
          mints: mintsRef.current,
          lockP2pkPubkey,
          mintsPreferred,
          displayMints: displayMintsRef.current,
        },
        identityStoreRef.current,
        wantFresh,
      );
      if (cancelled || !mountedRef.current) return;
      if (outcome.ok) setRequest(outcome.request);
      else {
        setError(outcome.failure);
        // Another request is recorded now, so the one on screen was retired:
        // it must not stay up for a payer to scan.
        const recorded = identityStoreRef.current.get(
          standingPaymentRequestKey(unit, purpose),
        );
        if (recorded && recorded !== operationIdRef.current) setRequest(null);
      }
      setIsLoading(false);
    })().catch(() => {
      // Restores the guarantee the old `try/finally` gave: whatever went wrong
      // after the wallet call — including a logger that threw — the field must
      // stop showing a spinner. `finally` itself cannot come back; the React
      // Compiler refuses to lower it and the hook would stop compiling.
      if (!cancelled && mountedRef.current) setIsLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [
    manager,
    unit,
    purpose,
    mintsKey,
    lockP2pkPubkey,
    mintsPreferred,
    displayMintsKey,
    generation,
    freshOnMount,
  ]);

  // Bumped when the input the request is resolved for changes, and on
  // unmount, so a rotation still in flight can tell its result is stale.
  const inputEpochRef = useRef(0);
  useEffect(
    () => () => {
      inputEpochRef.current += 1;
    },
    [
      manager,
      unit,
      purpose,
      mintsKey,
      lockP2pkPubkey,
      mintsPreferred,
      displayMintsKey,
    ],
  );

  // External rotations land in the identity store — re-resolve.
  useEffect(() => {
    if (!unit) return;
    const store = identityStoreRef.current;
    if (!store.subscribe) return;
    const key = standingPaymentRequestKey(unit, purpose);
    return store.subscribe(key, () => {
      const recorded = identityStoreRef.current.get(key);
      if (recorded && recorded === operationIdRef.current) return;
      setGeneration((g) => g + 1);
    });
  }, [unit, purpose]);

  // The dep list names the refs too. It used to read
  // `[manager, unit, lockP2pkPubkey]` while the body also reached
  // `mintsRef`/`displayMintsRef`/`identityStoreRef`/`mountedRef`, and a memo
  // the compiler cannot preserve switches it off for the whole hook. It stays
  // an explicit useCallback so `rotate`'s identity is stable for consumers
  // even where the compiler is not running (Jest), not only once compiled.
  const rotate = useCallback(async () => {
    if (!unit) return;
    const epoch = inputEpochRef.current;
    const outcome = await rotateStandingRequest(
      manager,
      {
        unit,
        purpose,
        mints: mintsRef.current,
        lockP2pkPubkey,
        mintsPreferred,
        displayMints: displayMintsRef.current,
      },
      identityStoreRef.current,
    );
    if (epoch !== inputEpochRef.current) return;
    // A failed rotation retired nothing, so the request on screen stays.
    if (outcome.ok) setRequest(outcome.request);
    setError(outcome.ok ? null : outcome.failure);
  }, [
    manager,
    unit,
    purpose,
    lockP2pkPubkey,
    mintsPreferred,
    mintsRef,
    displayMintsRef,
    identityStoreRef,
    inputEpochRef,
  ]);

  // Auto-rotation when a payment lands on the CURRENT standing request is driven
  // centrally by `usePaymentStatusListener` (the same chokepoint that rotates the
  // onchain deposit rail): it writes a fresh op id into the identity store, which
  // the observation effect above picks up and re-resolves. Keeping it there means
  // rotation happens even when this screen is closed.
  return { request, isLoading, error, rotate };
}
