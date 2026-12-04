import { readFileSync } from 'fs';
import path from 'path';
import { runInNewContext } from 'vm';
import ts from 'typescript';

const scriptPath = path.join(process.cwd(), 'scripts/regenerate-icons.js');
const script = readFileSync(scriptPath, 'utf8');

async function runGenerator(fetch: () => Promise<unknown>) {
  const writeFileSync = jest.fn();
  const exit = jest.fn();
  const modules = {
    path,
    typescript: ts,
    fs: {
      readFileSync: () => "export const icons = ['mdi:check', 'mdi:close'];",
      existsSync: () => false,
      mkdirSync: jest.fn(),
      writeFileSync,
    },
  };
  await runInNewContext(script, {
    __dirname: path.dirname(scriptPath),
    require: (name: keyof typeof modules) => modules[name],
    fetch,
    AbortSignal,
    console: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    process: { stdout: { write: jest.fn() }, exit },
  });
  return { writeFileSync, exit };
}

test.each(['http', 'network', 'missing'])(
  '%s failure preserves the existing icon registry',
  async (failure) => {
    const result = await runGenerator(async () => {
      if (failure === 'network') throw new Error('offline');
      return {
        ok: failure !== 'http',
        status: 503,
        json: async () => ({ icons: { check: { body: '<path />' } } }),
      };
    });
    expect(result.exit).toHaveBeenCalledWith(1);
    expect(result.writeFileSync).not.toHaveBeenCalled();
  }
);

test('a complete response writes the JSON consumed by Icon', async () => {
  const result = await runGenerator(async () => ({
    ok: true,
    json: async () => ({
      width: 24,
      height: 24,
      icons: { check: { body: '<path d="M0 0" />' }, close: { body: '<path d="M1 1" />' } },
    }),
  }));
  expect(result.exit).not.toHaveBeenCalled();
  expect(result.writeFileSync).toHaveBeenCalledTimes(1);
  const [destination, json] = result.writeFileSync.mock.calls[0];
  expect(destination).toBe(path.join(process.cwd(), 'assets/icons/generated.json'));
  expect(JSON.parse(json)).toEqual({
    'mdi:check': {
      svg: '<svg viewBox="0 0 24 24" width="1em" height="1em" ><path d="M0 0" /></svg>',
      width: 16,
      height: 16,
    },
    'mdi:close': {
      svg: '<svg viewBox="0 0 24 24" width="1em" height="1em" ><path d="M1 1" /></svg>',
      width: 16,
      height: 16,
    },
  });
});

const svgOf = (json: string, name: string) =>
  (JSON.parse(json) as Record<string, { svg: string }>)[name]!.svg;

test('an alias keeps its flip and rotation instead of drawing its parent unflipped', async () => {
  const result = await runGenerator(async () => ({
    ok: true,
    json: async () => ({
      width: 24,
      height: 24,
      icons: { 'arrow-left': { body: '<path d="M0 0" />' } },
      aliases: {
        // Iconify's shape: flips and quarter turns relative to the parent.
        check: { parent: 'arrow-left', hFlip: true },
        close: { parent: 'arrow-left', rotate: 1, width: 24, height: 12 },
      },
    }),
  }));
  expect(result.exit).not.toHaveBeenCalled();
  const json = result.writeFileSync.mock.calls[0][1] as string;
  expect(svgOf(json, 'mdi:check')).toBe(
    '<svg viewBox="0 0 24 24" width="1em" height="1em" >' +
      '<g transform="translate(24 0) scale(-1 1)"><path d="M0 0" /></g></svg>'
  );
  // A quarter turn swaps the box, as Iconify's own renderer does.
  expect(svgOf(json, 'mdi:close')).toBe(
    '<svg viewBox="0 0 12 24" width="1em" height="1em" >' +
      '<g transform="rotate(90 6 6)"><path d="M0 0" /></g></svg>'
  );
});

test('an alias with an offset box keeps its offset, and its flip and turn pivot on it', async () => {
  const result = await runGenerator(async () => ({
    ok: true,
    json: async () => ({
      width: 24,
      height: 24,
      icons: { 'arrow-left': { body: '<path d="M0 0" />' } },
      aliases: {
        // Iconify's documented padded alias: a 24x24 icon in a 32x32 box at (-4, -4).
        check: { parent: 'arrow-left', left: -4, top: -4, width: 32, height: 32 },
        // Expected output worked through Iconify's iconToSVG (utils/src/svg/build.ts).
        close: {
          parent: 'arrow-left',
          left: -2,
          top: -1,
          width: 20,
          height: 10,
          hFlip: true,
          rotate: 1,
        },
      },
    }),
  }));
  expect(result.exit).not.toHaveBeenCalled();
  const json = result.writeFileSync.mock.calls[0][1] as string;
  expect(svgOf(json, 'mdi:check')).toBe(
    '<svg viewBox="-4 -4 32 32" width="1em" height="1em" ><path d="M0 0" /></svg>'
  );
  expect(svgOf(json, 'mdi:close')).toBe(
    '<svg viewBox="0 0 10 20" width="1em" height="1em" >' +
      '<g transform="rotate(90 5 5) translate(18 1) scale(-1 1)"><path d="M0 0" /></g></svg>'
  );
});

test.each([
  ['an icon body that is not a string', { icons: { check: { body: 42 }, close: { body: '' } } }],
  ['icons that are not objects', { icons: { check: '<path />', close: '<path />' } }],
  ['an alias without a parent', { icons: { check: { body: '' } }, aliases: { close: {} } }],
  [
    'an alias that brings its own body',
    { icons: { check: { body: '<path />' } }, aliases: { close: { parent: 'check', body: 42 } } },
  ],
  [
    'an offset that is not a number',
    { icons: { check: { body: '', left: '-4' }, close: { body: '' } } },
  ],
  ['a reply that is not an object', ['<path />']],
])('a malformed reply (%s) leaves the registry unchanged', async (_case, reply) => {
  const result = await runGenerator(async () => ({ ok: true, json: async () => reply }));
  expect(result.exit).toHaveBeenCalledWith(1);
  expect(result.writeFileSync).not.toHaveBeenCalled();
});
