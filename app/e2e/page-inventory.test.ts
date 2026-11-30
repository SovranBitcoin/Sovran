import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { PAGE_ROUTES } from './schema/page-routes';
import { CANONICAL_PAGES } from './schema/pages';
import { CORE_WALLET_SCREENS } from './smoke.mjs';

const inventory = readFileSync(
  resolve(import.meta.dir, '../../docs/testing-page-testability.md'),
  'utf8'
);

function tableRows(heading: string): string[][] {
  const section = inventory.split('\n## ').find((part) => part.startsWith(`${heading}\n`));
  return (section ?? '')
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .slice(2)
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim())
    );
}

test('the inventory lists every canonical page and its current aliases with a brief', () => {
  const rows = tableRows('Current inventory');
  const expected = CANONICAL_PAGES.map((page) => {
    const aliases = PAGE_ROUTES[page]?.map((route) => `\`${route}\``).join('<br>');
    return [`\`${page}\``, aliases || 'Non-route surface'];
  });
  expect(rows.map((row) => row.slice(0, 2))).toEqual(expected);
  expect(rows.filter((row) => row.length !== 3 || !row[2])).toEqual([]);
});

test('every Expo page file appears exactly once in PAGE_ROUTES', () => {
  const navigationFiles = ['_layout.tsx', '+native-intent.tsx', '+html.tsx'];
  const routes = readdirSync(resolve(import.meta.dir, '../app'), {
    recursive: true,
    encoding: 'utf8',
  })
    .filter((file) => file.endsWith('.tsx') && !navigationFiles.includes(basename(file)))
    .map((file) => file.split(sep).join('/'));
  expect(Object.values(PAGE_ROUTES).flat().sort()).toEqual(routes.sort());
});

test('the documented smoke plan matches the runner', () => {
  const expected = CORE_WALLET_SCREENS.map(({ page, url }) => [`\`${page}\``, `\`${url}\``]);
  expect(tableRows('Current smoke plan')).toEqual(expected);
});
