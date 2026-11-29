/**
 * Public barrel for the Sovran logger.
 *
 * The logger split lives in sibling files so each concern is its own deep
 * module behind a small interface (audit 56 F-004):
 *
 *   loggerCore.ts    — types, RingBuffer, createLogger, log, child loggers,
 *                      init helpers, redactError
 *   loggerJsThread   — JS-thread heartbeat monitor (auto-arms on import)
 *   loggerUiThread   — UI-thread frame-drop sampler (auto-arms on import)
 *   loggerGlobalErrors — uncaught + React-reported error capture (auto-arms)
 *   loggerDefer      — InteractionManager-aware scheduler
 *   loggerHooks      — useRenderLogger / useLifecycleLogger
 *   loggerUI         — <Log>, the named screen container
 *
 * Importing this barrel arms the JS-thread monitor as a side effect; the
 * monitor is gated to __DEV__ inside loggerJsThread, so production builds
 * still skip the heartbeat.
 */

// Side-effect imports: must run on barrel load so the dev heartbeat starts and
// uncaught errors get a stack in the ring buffer from the first frame.
import './loggerJsThread';
import './loggerUiThread';
import './loggerGlobalErrors';
import './loggerIdleCounters';

export type { Logger, RedactedError } from './loggerCore';

export {
  createLogger,
  monotonicNow,
  SHOW_LOGS,
  IS_E2E_LOG_BUILD,
  applyVerboseLogging,
  log,
  initLog,
  initPhase,
  initPhaseSync,
  useInitMount,
  redactError,
  redactKnownSecretSubstrings,
  secretStringKind,
  mintUrlLogFields,
  nfcLog,
  cashuLog,
  nostrLog,
  walletLog,
  paymentLog,
  apiLog,
  storeLog,
  aiLog,
  chatLog,
  bitchatLog,
  popupLog,
  mapLog,
  themeLog,
} from './loggerCore';

export { applyFileLogging, exportLogFile, clearLogFile, getLogFileInfo } from './loggerFile';
export type { LogFileInfo } from './loggerFile';

export { stopJSThreadMonitor } from './loggerJsThread';
export { stopFrameDropMonitor } from './loggerUiThread';
export { deferWork } from './loggerDefer';
export { timedDerive } from './loggerTimedDerive';
export { useRenderLogger, useLifecycleLogger, useMountLog } from './loggerHooks';
export { Log } from './loggerUI';
