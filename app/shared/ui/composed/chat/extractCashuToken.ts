import { isValidEcashToken } from 'wallet';

import { cashuLog } from '@/shared/lib/logger';

/**
 * Scan a chat-message body for an embedded `cashuA…`/`cashuB…` token. Returns
 * the longest valid prefix when found, otherwise `null`. Shared across DM
 * surfaces (NIP-04, NIP-17, MLS, BitChat) so any inline ecash send renders a
 * redeem affordance regardless of transport.
 */
export function extractCashuToken(content: string): string | null {
  if (!content || typeof content !== 'string') {
    cashuLog.debug('chat.ecash_token.extract.result', {
      reason: 'empty',
      contentLength: typeof content === 'string' ? content.length : null,
      found: false,
    });
    return null;
  }

  // A message that is only a token is read whole, whatever its length: the
  // scan below is bounded for tokens inside text, and a many-proof Nut Drop
  // can be longer than that bound.
  const message = content.trim();
  if (/^cashu[ab]/i.test(message) && !/\s/.test(message) && isValidEcashToken(message)) {
    cashuLog.info('chat.ecash_token.extract.result', {
      reason: 'whole-message',
      contentLength: content.length,
      tokenLength: message.length,
      prefixKind: message.slice(0, 6).toLowerCase(),
      found: true,
    });
    return message;
  }

  // P2PK-locked proofs carry ~150-byte JSON secrets (vs 64-hex plain), so a
  // many-proof locked token comfortably exceeds the old 5000-char cap.
  const maxTokenLength = 10000;
  // Every prefix is tried, in order: an earlier one that only looks like the
  // start of a token ("cashuB is neat: <token>", "cashuB:<token>") must not
  // hide the real one. Each try decodes up to maxTokenLength characters, so a
  // message gets at most two full scans' worth, however many prefixes it holds.
  let attemptsLeft = 2 * maxTokenLength;
  const prefix = /cashu[ab]/gi;
  let tried = false;
  for (let match = prefix.exec(content); match && attemptsLeft > 0; match = prefix.exec(content)) {
    tried = true;
    const remainingText = content.slice(match.index);
    let token = '';

    // Fast path: a Nut Drop message body IS the token (no trailing prose), so
    // try the whole run up to the first whitespace before the O(n²) per-char
    // scan — that loop decodes the candidate on every iteration.
    const whitespaceMatch = /\s/.exec(remainingText);
    const runLength = whitespaceMatch ? whitespaceMatch.index : remainingText.length;
    const wholeCandidate = remainingText.slice(0, Math.min(runLength, maxTokenLength));
    attemptsLeft -= 1;
    if (wholeCandidate.length > 6 && isValidEcashToken(wholeCandidate)) {
      cashuLog.info('chat.ecash_token.extract.result', {
        reason: 'whole-candidate',
        contentLength: content.length,
        tokenLength: wholeCandidate.length,
        prefixKind: wholeCandidate.slice(0, 6).toLowerCase(),
        found: true,
      });
      return wholeCandidate;
    }

    for (let i = 6; i <= Math.min(remainingText.length, maxTokenLength) && attemptsLeft > 0; i++) {
      attemptsLeft -= 1;
      const candidate = remainingText.slice(0, i);
      if (isValidEcashToken(candidate)) {
        token = candidate;
      } else if (token) {
        break;
      }

      if (/\s/.test(remainingText[i]) && !token) {
        break;
      }
    }

    if (token) {
      cashuLog.info('chat.ecash_token.extract.result', {
        reason: 'incremental-candidate',
        contentLength: content.length,
        tokenLength: token.length,
        prefixKind: token.slice(0, 6).toLowerCase(),
        found: true,
      });
      return token;
    }
  }

  if (!tried) {
    cashuLog.debug('chat.ecash_token.extract.result', {
      reason: 'no-prefix',
      contentLength: content.length,
      found: false,
    });
    return null;
  }

  cashuLog.debug('chat.ecash_token.extract.result', {
    reason: 'invalid-candidate',
    contentLength: content.length,
    found: false,
  });
  return null;
}
