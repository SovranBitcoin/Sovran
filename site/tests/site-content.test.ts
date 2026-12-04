import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { siteCopy } from '../../copy/src/site';

test('FAQ explains conditional recovery and the specific messaging-key risk', () => {
  const recovery = siteCopy.faq.find(item => item.question === 'How do I back it up?')!.answer;
  expect(recovery).toContain('best-effort search for mints');
  expect(recovery).toContain('available records');
  expect(recovery).toContain('back up its private key separately');
  const identity = siteCopy.faq.find(item => item.question === 'Is my public identity connected to my money?')!.answer;
  expect(identity).toContain('separate Nostr identity keys and Cashu wallet keys');
  expect(identity).toContain('does not recreate your Cashu wallet');
  expect(identity).toContain('retained messages and spend unredeemed ecash tokens inside them');
});

test('mint comparisons retain the reserve and future-reliability limits', () => {
  const custody = siteCopy.faq.find(item => item.question === 'Do I hold my own money?')!.answer;
  expect(custody).toContain('issuing mint holds the backing bitcoin');
  expect(custody).toContain('Community reviews, operator reputations, and payment-test results from auditors');
  expect(custody).toContain('do not prove reserves or guarantee future reliability');
});

test('FAQ source and license links are explicit and availability points to the download page', () => {
  const links = siteCopy.faq.flatMap(item => 'links' in item ? [...item.links] : []);
  expect(links.map(link => link.href)).toEqual([
    'https://github.com/SovranBitcoin/Sovran',
    'https://github.com/SovranBitcoin/Sovran/blob/main/LICENSE',
    '/download',
  ]);
  const faq = readFileSync(new URL('../src/pages/faq.astro', import.meta.url), 'utf8');
  expect(faq).toContain('href={link.href}');
  expect(faq).not.toMatch(/<details\b|<summary\b|<script\b/);
  // Old links to sovran.money/#download still land on the home download buttons.
  expect(readFileSync(new URL('../src/pages/index.astro', import.meta.url), 'utf8')).toContain('id="download"');
});
