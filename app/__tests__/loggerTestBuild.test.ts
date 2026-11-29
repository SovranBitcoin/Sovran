/**
 * A build that is not a development build logs nothing and writes no file.
 */

type Logger = typeof import('@/shared/lib/logger');

function loadLogger(): { logger: Logger; files: Map<string, string> } {
  const files = new Map<string, string>();
  jest.resetModules();
  const uriOf = (parts: (string | { uri: string })[]) =>
    parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
  jest.doMock('expo-file-system', () => ({
    Paths: { document: { uri: 'doc' }, cache: { uri: 'cache' } },
    Directory: class {
      uri: string;
      exists = true;
      constructor(...parts: (string | { uri: string })[]) {
        this.uri = uriOf(parts);
      }
      create() {}
    },
    File: class {
      uri: string;
      constructor(...parts: (string | { uri: string })[]) {
        this.uri = uriOf(parts);
      }
      get exists() {
        return files.has(this.uri);
      }
      get size() {
        return (files.get(this.uri) ?? '').length;
      }
      create() {
        if (!files.has(this.uri)) files.set(this.uri, '');
      }
      write(content: string, options?: { append?: boolean }) {
        files.set(this.uri, (options?.append ? (files.get(this.uri) ?? '') : '') + content);
      }
      textSync() {
        return files.get(this.uri) ?? '';
      }
      delete() {
        files.delete(this.uri);
      }
    },
  }));
  jest.doMock('expo-sharing', () => ({
    isAvailableAsync: async () => false,
    shareAsync: async () => {},
  }));
  // jest-expo/node reports 'web', which the file transport skips by design.
  // Babel rewrites `import { Platform } from 'react-native'` to this module.
  (require('react-native-web/dist/exports/Platform') as { default: { OS: string } }).default.OS =
    'ios';
  const globals = globalThis as { __DEV__?: boolean };
  const wasDev = globals.__DEV__;
  globals.__DEV__ = false;
  try {
    return { logger: require('@/shared/lib/logger') as Logger, files };
  } finally {
    globals.__DEV__ = wasDev;
  }
}

// Transports are handed each entry on a microtask.
const drainMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('logging outside a development build', () => {
  it('a store build logs nothing and writes no file', async () => {
    const { logger, files } = loadLogger();

    logger.applyFileLogging(true);
    logger.log.info('test.store_build.entry', { n: 1 });
    await drainMicrotasks();
    await logger.exportLogFile();

    expect(logger.SHOW_LOGS).toBe(false);
    expect(files.size).toBe(0);
  });
});
