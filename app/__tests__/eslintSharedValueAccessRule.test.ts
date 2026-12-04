/**
 * @jest-environment node
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { type Linter, RuleTester } from 'eslint';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the plugin is CommonJS, loaded by eslint.config.js.
const plugin = require('../eslint-plugin-reanimated');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- untyped CommonJS config, as eslint.config.js loads it.
const expoConfig: Linter.Config[] = require('eslint-config-expo/flat');

// The rule needs type information: borrow the TypeScript parser the app's lint
// config already gets from eslint-config-expo. The project service only knows
// files on disk, so every case is linted under one of the fixtures' names.
const parser = expoConfig.find((block) => block.languageOptions?.parser)?.languageOptions?.parser;
const appRoot = path.resolve(__dirname, '..');
const fixtures = path.join(__dirname, 'fixtures', 'sharedValueAccess');
const flagged = path.join(fixtures, 'flagged.tsx');
const passes = path.join(fixtures, 'passes.tsx');

const tester = new RuleTester({
  languageOptions: {
    parser,
    parserOptions: { projectService: true, tsconfigRootDir: appRoot },
  },
});

// The first case loads the app's TypeScript project.
jest.setTimeout(120_000);

// RuleTester declares its own describe/it blocks: one test per case.
tester.run('shared-value-access', plugin.rules['shared-value-access'], {
  valid: [
    // `.get()`/`.set()` everywhere, and `.value` on an event and a plain object.
    { filename: passes, code: readFileSync(passes, 'utf8') },
  ],
  invalid: [
    {
      // useSharedValue, useDerivedValue, a module-level makeMutable and a
      // `SharedValue<T>` parameter, each read or written through `.value`.
      filename: flagged,
      code: readFileSync(flagged, 'utf8'),
      output: readFileSync(passes, 'utf8'),
      errors: [
        { messageId: 'read', data: { name: 'bolt' }, line: 15 },
        { messageId: 'read', data: { name: 'energy' }, line: 15 },
        { messageId: 'write', data: { name: 'bolt' }, line: 18 },
        { messageId: 'write', data: { name: 'carouselX' }, line: 19 },
        { messageId: 'read', data: { name: 'scaled' }, line: 22 },
        { messageId: 'read', data: { name: 'scrollY' }, line: 22 },
      ],
    },
    {
      // Compound writes are flagged but have no mechanical rewrite.
      filename: flagged,
      code: `import { useSharedValue } from 'react-native-reanimated';
export function useFixture() {
  const count = useSharedValue(0);
  return () => {
    count.value += 1;
    count.value++;
  };
}
`,
      output: null,
      errors: [{ messageId: 'write' }, { messageId: 'write' }],
    },
  ],
});
