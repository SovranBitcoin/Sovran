import { useState, useEffect, useCallback, useRef } from 'react';

import type { GetInfoResponse } from '@cashu/cashu-ts';

import { fetchMintInfo } from '@/shared/lib/apiClient';
import { normalizeUrlForApi } from '@/shared/lib/url';
import { log, mintUrlLogFields } from '@/shared/lib/logger';

/**
 * What is known about the typed value. One value, so a result can never be
 * read while another address is being checked, and `valid` and `invalid` name
 * the address (`url`, as `normalizeUrlForApi` gives it) they are about.
 */
export type MintValidation =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'valid'; url: string; mintInfo: GetInfoResponse }
  | { status: 'invalid'; url: string; reason: 'not-a-url' | 'unreachable' };

const IDLE: MintValidation = { status: 'idle' };
const CHECKING: MintValidation = { status: 'checking' };

/**
 * Debounced mint URL validation via fetchMintInfo.
 * Marks a mint as valid only when its /v1/info endpoint responds successfully.
 */
export function useDebouncedMintValidation(debounceMs: number = 800) {
  const [validation, setValidation] = useState<MintValidation>(IDLE);
  const [url, setUrl] = useState('');
  const debounceTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Tracks the in-flight validation. Each new keystroke aborts the previous
  // request so a slow mint that responds after the user has typed past it
  // can't overwrite the result for the current URL.
  const inFlightRef = useRef<AbortController | null>(null);

  const validateUrl = useCallback(async (mintUrl: string) => {
    const normalizedUrl = normalizeUrlForApi(mintUrl);

    try {
      new URL(normalizedUrl);
    } catch {
      log.debug('mint.validate.invalid_url', { mintUrlLength: mintUrl.length });
      setValidation({ status: 'invalid', url: normalizedUrl, reason: 'not-a-url' });
      return;
    }

    const controller = new AbortController();
    inFlightRef.current = controller;

    log.debug('mint.validate.start', { ...mintUrlLogFields(normalizedUrl) });

    const mintInfoResult = await fetchMintInfo(normalizedUrl, { signal: controller.signal });
    if (controller.signal.aborted) return;

    const mintInfo = mintInfoResult.isOk() ? mintInfoResult.value : null;
    if (mintInfo === null) {
      log.warn('mint.validate.unreachable', { ...mintUrlLogFields(normalizedUrl) });
      setValidation({ status: 'invalid', url: normalizedUrl, reason: 'unreachable' });
    } else {
      log.info('mint.validate.result', { ...mintUrlLogFields(normalizedUrl), isValid: true });
      setValidation({ status: 'valid', url: normalizedUrl, mintInfo });
    }
  }, []);

  const debouncedValidate = useCallback(
    (mintUrl: string) => {
      setUrl(mintUrl);

      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current);
      }
      // The answer on its way is for the value this one replaces.
      inFlightRef.current?.abort();
      inFlightRef.current = null;

      if (!mintUrl.trim()) {
        setValidation(IDLE);
        return;
      }

      setValidation(CHECKING);

      debounceTimeoutRef.current = setTimeout(() => {
        void validateUrl(mintUrl);
      }, debounceMs);
    },
    [validateUrl, debounceMs]
  );

  useEffect(() => {
    return () => {
      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current);
      }
      inFlightRef.current?.abort();
    };
  }, []);

  const reset = useCallback(() => {
    setUrl('');
    setValidation(IDLE);
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
    }
    inFlightRef.current?.abort();
    inFlightRef.current = null;
  }, []);

  return {
    url,
    setUrl: debouncedValidate,
    validation,
    reset,
  };
}
