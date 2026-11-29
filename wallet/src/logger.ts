// ---------------------------------------------------------------------------
// logger — UI-agnostic logger seam
//
// Internal modules log through `logger` instead of reaching for `console.*`
// directly. The default implementation is a no-op so the package stays
// runtime- and consumer-agnostic; consumers inject a real `CocoLogger` (e.g.
// sovran-app's `paymentLog`) by passing `logger` to `createColada`,
// which forwards the value to `setLogger`.
//
// One adapter is the no-op default (used by tests and standalone consumers);
// the other is whatever consumer-supplied logger is wired in. That makes
// this a real seam, not pass-through indirection.
// ---------------------------------------------------------------------------

export interface CocoLogger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
  /** False when calls at `level` are dropped (a release build), so callers can skip building fields. */
  isLevelEnabled?(level: 'debug' | 'info' | 'warn' | 'error'): boolean;
}

const noopLogger: CocoLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

let current: CocoLogger = noopLogger;
let loggerGeneration = 0;

/**
 * Replace the package-wide logger. Pass `null` to reset to the no-op
 * default. Intended to be called once at boot from the consumer; a host
 * with multiple concurrent payment surfaces would clobber prior wiring.
 */
export function setLogger(next: CocoLogger | null): void {
  const previousWasNoop = current === noopLogger;
  const nextLogger = next ?? noopLogger;
  const generation = ++loggerGeneration;
  const target = next ?? current;
  try {
    target.debug('logger.set', {
      generation,
      provided: next != null,
      previousWasNoop,
      nextIsNoop: nextLogger === noopLogger,
    });
  } catch {
    // Logger wiring must never break payment setup.
  }
  current = nextLogger;
}

/**
 * Package-wide logger. Always read through this binding so swapping the
 * underlying implementation via `setLogger` takes effect for every caller.
 */
export const logger: CocoLogger = {
  debug: (event, fields) => current.debug(event, fields),
  info: (event, fields) => current.info(event, fields),
  warn: (event, fields) => current.warn(event, fields),
  error: (event, fields) => current.error(event, fields),
};

/** Whether a call at `level` is recorded; guard costly log fields with it. */
export function isLogLevelEnabled(level: 'debug' | 'info' | 'warn' | 'error'): boolean {
  return current !== noopLogger && (current.isLevelEnabled?.(level) ?? true);
}

/**
 * Normalize an unknown thrown value into a logger field. Errors keep
 * their message; everything else is coerced to a string. Use this in
 * catch blocks so the log fields stay structured.
 */
export function errField(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return String(e);
  } catch {
    return '<unloggable>';
  }
}

/**
 * Call a notification handler the host supplied. A handler only hears what
 * has happened: whatever it throws, at once or from the promise it returns,
 * is logged as `event` and goes no further, so no handler can change a
 * payment or keep a later notification from being sent.
 */
export function notifyQuietly(
  event: string,
  fields: Record<string, unknown>,
  call: () => unknown,
): void {
  const failed = (error: unknown) =>
    logger.warn(event, { ...fields, error: errField(error) });
  try {
    Promise.resolve(call()).catch(failed);
  } catch (error) {
    failed(error);
  }
}

export function mintUrlFields(mintUrl: string | null | undefined): Record<string, unknown> {
  return {
    hasMintUrl: !!mintUrl,
    mintUrlLength: mintUrl?.length ?? 0,
  };
}
