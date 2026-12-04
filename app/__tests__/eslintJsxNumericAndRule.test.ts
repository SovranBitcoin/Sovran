/**
 * @jest-environment node
 */

import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { RuleTester, type Linter } from 'eslint';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the plugin is CommonJS, loaded by eslint.config.js.
const plugin = require('../eslint-plugin-jsx-render');
type ConfigBlock = { languageOptions?: { parser?: Linter.Parser } };
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS; eslint.config.js gets its `.tsx` parser from this config.
const expoConfig: ConfigBlock[] = require('eslint-config-expo/flat');
const parser = expoConfig.find((block) => block.languageOptions?.parser)?.languageOptions?.parser;

// The rule reads types, so each case is checked as a `.tsx` file in an empty
// folder outside the repo: no tsconfig applies and the app is never loaded.
const root = mkdtempSync(path.join(tmpdir(), 'jsx-numeric-and-'));
const tester = new RuleTester({
  languageOptions: {
    parser,
    parserOptions: {
      ecmaFeatures: { jsx: true },
      projectService: { allowDefaultProject: ['*.tsx'] },
      tsconfigRootDir: root,
    },
  },
});

const DECLARATIONS = `
  declare const View: (props: { children?: unknown; badge?: unknown }) => null;
  declare const Row: () => null;
  declare const step: { timestamp?: number; info?: string; done: boolean };
  declare const count: number;
  declare const total: bigint;
  declare const slot: string | number | boolean | null | undefined | { type: string };
  declare const index: 1 | 2;
  declare const level: 0 | 1;
  declare const sats: number & { readonly brand: unique symbol };
  declare const page: (1 | 2) & { readonly brand: unique symbol };
`;
const code = (jsx: string) => ({
  code: `${DECLARATIONS}\nexport const a = ${jsx};`,
  filename: path.join(root, 'case.tsx'),
});
const numeric = (operand: string) => ({ messageId: 'numeric', data: { operand } });

// RuleTester declares its own describe/it blocks: one test per case.
tester.run('no-numeric-and', plugin.rules['no-numeric-and'], {
  valid: [
    code('<View>{step.timestamp ? <Row /> : null}</View>'),
    code('<View>{step.timestamp !== undefined && <Row />}</View>'),
    code('<View>{count > 0 && <Row />}</View>'),
    code('<View>{!!count && <Row />}</View>'),
    code('<View>{step.done && <Row />}</View>'),
    code('<View>{step.info && <Row />}</View>'),
    code('<View>{index && <Row />}</View>'),
    code('<View>{page && <Row />}</View>'),
    // `||` replaces a falsy left side and a test only reads it, so the zero never reaches React.
    code('<View>{(count && <Row />) || null}</View>'),
    code('<View>{(step.done ? count && <Row /> : null) || null}</View>'),
    code('<View>{(count && step.done) || <Row />}</View>'),
    code('(count && <Row />) || null'),
    code('<View>{(count && <Row />) ? <Row /> : null}</View>'),
    code('<View>{!(count && <Row />) && <Row />}</View>'),
    // A number that is not rendered is no concern of this rule.
    code('<View badge={count && step.done} />'),
    code('count && step.done'),
  ],
  invalid: [
    { ...code('<View>{step.timestamp && <Row />}</View>'), errors: [numeric('step.timestamp')] },
    { ...code('<View>{count && <Row />}</View>'), errors: [numeric('count')] },
    { ...code('<View>{total && <Row />}</View>'), errors: [numeric('total')] },
    { ...code('<View>{level && <Row />}</View>'), errors: [numeric('level')] },
    { ...code('<View>{slot && <Row />}</View>'), errors: [numeric('slot')] },
    { ...code('<View>{step.done && count && <Row />}</View>'), errors: [numeric('count')] },
    { ...code('<View>{step.done ? count && <Row /> : null}</View>'), errors: [numeric('count')] },
    { ...code('<View>{count && step.info}</View>'), errors: [numeric('count')] },
    // A branded number is still a number, and zero is not nullish.
    { ...code('<View>{sats && <Row />}</View>'), errors: [numeric('sats')] },
    { ...code('<View>{(count && <Row />) ?? null}</View>'), errors: [numeric('count')] },
    { ...code('<View>{step.done || (count && <Row />)}</View>'), errors: [numeric('count')] },
    // Rendered later, wherever the chain is written.
    { ...code('count && <Row />'), errors: [numeric('count')] },
    { ...code('<View badge={count && <Row />} />'), errors: [numeric('count')] },
  ],
});
