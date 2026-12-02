/**
 * Invoices and what @gandlaf21/bolt11-decode (removed) read from them, recorded
 * while it was still installed. `null` is an invoice it refused.
 *
 * Four vectors differ from that record on purpose, each marked below: the old
 * decoder accepted them, BOLT 11 does not.
 *
 * Six more were recorded without a payment hash, which the old decoder did not
 * ask for. Each now carries one (and a description hash where it has no
 * description), added after the recording; the fields read are as recorded.
 */

import { describe, expect, it } from 'vitest';

import { decodeBolt11Invoice } from '../../src/bolt11';

type Fields = [
  amountSat: number | null,
  amountMsat: number | null,
  timestampSec: number,
  expirySec: number | null,
  description: string | null,
];

const VECTORS: [name: string, invoice: string, fields: Fields | null][] = [
  [
    'whole bitcoin, no multiplier',
    'lnbc21pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8agyen7',
    [200000000, 200000000000, 1700000000, null, 'coffee'],
  ],
  [
    'milli',
    'lnbc20m1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8dt96mz',
    [2000000, 2000000000, 1700000000, null, 'coffee'],
  ],
  [
    'micro',
    'lnbc2500u1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5xqzpuqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x85h5xy2',
    [250000, 250000000, 1700000000, 60, 'coffee'],
  ],
  [
    'nano',
    'lnbc10n1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x87ugq5d',
    [1, 1000, 1700000000, null, 'coffee'],
  ],
  [
    'sub-sat pico',
    'lnbc11000p1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8yalqhj',
    [2, 1100, 1700000000, null, 'coffee'],
  ],
  [
    'pico not a multiple of ten',
    'lnbc11p1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8285w3x',
    null,
  ],
  [
    'unknown multiplier',
    'lnbc11x1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x89j029h',
    null,
  ],
  [
    'zero amount',
    'lnbc01pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8q8ucks',
    // Was read as amountless. BOLT 11: the amount is a positive integer.
    null,
  ],
  [
    'no amount',
    'lnbc1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8n8tn4r',
    [null, null, 1700000000, null, 'coffee'],
  ],
  [
    'no amount, regtest',
    'lnbcrt1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x86lzf9y',
    [null, null, 1700000000, null, 'coffee'],
  ],
  [
    'regtest amount',
    'lnbcrt50u1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8nt2jus',
    [5000, 5000000, 1700000000, null, 'coffee'],
  ],
  [
    'testnet',
    'lntb1m1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8746r32',
    [100000, 100000000, 1700000000, null, 'coffee'],
  ],
  [
    'signet',
    'lntbs1m1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x84fqwe9',
    [100000, 100000000, 1700000000, null, 'coffee'],
  ],
  [
    'simnet',
    'lnsb1m1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x86kn7nl',
    [100000, 100000000, 1700000000, null, 'coffee'],
  ],
  [
    'unknown network',
    'lnltc1m1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gr02qa',
    null,
  ],
  [
    '21 million bitcoin',
    'lnbc210000001pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x895evuh',
    [2100000000000000, 2100000000000000000, 1700000000, null, 'coffee'],
  ],
  [
    'over 21 million bitcoin',
    'lnbc210000011pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8l84c2s',
    null,
  ],
  [
    'unicode description',
    'lnbc1u1pj48ugqpp58888888888888888888888888888888888888888888888888888dqhu2vf2grrv9nv82fq7z0efyqqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8vumu3f',
    [100, 100000, 1700000000, null, '☕ café 🔐'],
  ],
  [
    'byte-order mark kept',
    'lnbc1u1pj48ugqpp58888888888888888888888888888888888888888888888888888dq8a7am77qqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8qptdjk',
    [100, 100000, 1700000000, null, '\ufeffx'],
  ],
  [
    'empty description',
    'lnbc1u1pj48ugqpp58888888888888888888888888888888888888888888888888888dqqqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8k6n7ud',
    [100, 100000, 1700000000, null, ''],
  ],
  [
    'first of two descriptions',
    'lnbc1u1pj48ugqpp58888888888888888888888888888888888888888888888888888dq9dahx2dq9w3mk7qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8d39fzr',
    [100, 100000, 1700000000, null, 'one'],
  ],
  [
    'first of two expiries',
    'lnbc1u1pj48ugqpp58888888888888888888888888888888888888888888888888888hp58888888888888888888888888888888888888888888888888888xqzpuxqzz6qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8wgfnxe',
    [100, 100000, 1700000000, 60, null],
  ],
  [
    'empty expiry',
    'lnbc1u1pj48ugqpp58888888888888888888888888888888888888888888888888888hp58888888888888888888888888888888888888888888888888888xqqqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8rgyg60',
    [100, 100000, 1700000000, 0, null],
  ],
  [
    'unknown tags skipped',
    'lnbc1u1pj48ugqpp58888888888888888888888888888888888888888888888888888zqrpzrlqpydq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8nfkc9m',
    [100, 100000, 1700000000, null, 'coffee'],
  ],
  [
    'length past the end',
    'lnbc1u1pj48ugqdpqvd6hgqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gu69s9',
    // Was read with the description cut short at the signature.
    null,
  ],
  [
    'no tags',
    'lnbc1u1pj48ugqqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8jn2etr',
    // Was read as an invoice for 100 sats. BOLT 11: a reader fails one with
    // no payment hash.
    null,
  ],
  [
    'upper case',
    'LNBC2500U1PJ48UGQPP58888888888888888888888888888888888888888888888888888DQ2VDHKVEN9V5QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7LQPZRY9X8GF2TVDW0S3JN54KHCE6MUA7LQPZRY9X8GF2TVDW0S3JN54KHCE6MUA7LQPZRY9X8WYK8FF',
    [250000, 250000000, 1700000000, null, 'coffee'],
  ],
  [
    'mixed case',
    'lnBC2500u1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8wyk8ff',
    null,
  ],
  [
    'bad checksum',
    'lnbc2500u1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8wyk8fq',
    null,
  ],
  [
    'truncated',
    'lnbc2500u1pj48ugqpp588888888888888888888',
    null,
  ],
  [
    'lightning: prefix',
    'lightning:lnbc2500u1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8wyk8ff',
    null,
  ],
  [
    'leading space',
    ' lnbc2500u1pj48ugqpp58888888888888888888888888888888888888888888888888888dq2vdhkven9v5qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8wyk8ff',
    null,
  ],
  [
    'shorter than a signature',
    'lnbc1u1pzrn7fwva',
    // Was read with a timestamp of 0. An invoice always has a signature.
    null,
  ],
  [
    'BOLT 11 donation',
    'lnbc1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq8rkx3yf5tcsyz3d73gafnh3cax9rn449d9p5uxz9ezhhypd0elx87sjle52x86fux2ypatgddc6k63n7erqz25le42c4u4ecky03ylcqca784w',
    [null, null, 1496314658, null, 'Please consider supporting this project'],
  ],
  [
    'BOLT 11 coffee',
    'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp',
    [250000, 250000000, 1496314658, 60, '1 cup coffee'],
  ],
];

describe('decodeBolt11Invoice vectors', () => {
  it.each(VECTORS)('%s', (_name, invoice, fields) => {
    const info = decodeBolt11Invoice(invoice);
    expect(
      info && [
        info.amountSat,
        info.amountMsat,
        info.timestampSec,
        info.expirySec,
        info.description,
      ],
    ).toEqual(fields);
  });
});
