/**
 * What a mint's change list says for the patches that used to be misread or
 * left out: a payment-method list swapped whole, a method entry with no
 * readable name, a limit whose method has since moved in the list, and limits
 * that moved in more than one unit at once.
 *
 * Patches are built by the app's own `diffMintInfo` wherever a real pair of
 * NUT-06 answers can produce them.
 */
import type { Entry, PatchOp } from '@/features/mint/lib/mintChanges/decode';
import { buildMintChangeListItems } from '@/features/mint/lib/mintChanges/groupEntries';
import { interpretPatch, type MintChangeFact } from '@/features/mint/lib/mintChanges/interpret';
import {
  canonicalizeMintInfo,
  diffMintInfo,
  type CanonicalMintInfo,
} from '@/features/mint/lib/mintChanges/localDiff';
import { phraseFacts } from '@/features/mint/lib/mintChanges/phrase';

const bolt11 = (unit: string, limits: Record<string, number> = {}) => ({
  method: 'bolt11',
  unit,
  ...limits,
});

function info(nuts: Record<string, unknown>): CanonicalMintInfo {
  const canonical = canonicalizeMintInfo({ name: 'A mint', version: 'x/1', nuts });
  if (!canonical) throw new Error('not NUT-06');
  return canonical;
}

const texts = (patch: PatchOp[], nuts?: Record<string, unknown>) =>
  phraseFacts(interpretPatch(patch, nuts)).map((p) => p.text);

describe('a payment-method list replaced whole', () => {
  const before = [bolt11('sat'), { method: 'onchain', unit: 'sat' }];

  it('reports the methods only the old list held as dropped, and only the new ones as added', () => {
    const after = [bolt11('sat'), { method: 'bolt12', unit: 'sat' }];
    const patch = [
      { op: 'test', path: '/nuts/4/methods', value: before },
      { op: 'replace', path: '/nuts/4/methods', value: after },
    ];

    expect(interpretPatch(patch)).toEqual([
      { kind: 'rail', action: 'removed', direction: 'receive', method: 'onchain', unit: 'sat' },
      { kind: 'rail', action: 'added', direction: 'receive', method: 'bolt12', unit: 'sat' },
    ]);
  });

  it('says a mint dropped its methods when its list comes back as null', () => {
    // How a Go mint serializes an empty list.
    const patch = diffMintInfo(
      info({ '5': { methods: before } }),
      info({ '5': { methods: null } })
    );

    expect(patch.map((op) => op.op)).toEqual(['test', 'replace']);
    expect(texts(patch)).toEqual(['dropped Lightning sending', 'dropped Onchain sending']);
  });

  it('reads a whole NUT-04 entry replaced by something that is not one the same way', () => {
    const patch = diffMintInfo(info({ '4': { methods: before } }), info({ '4': [] }));

    expect(texts(patch)).toEqual(['dropped Lightning receiving', 'dropped Onchain receiving']);
  });
});

describe('a method with no readable name', () => {
  it('is still reported when it is added', () => {
    const patch = diffMintInfo(
      info({ '4': { methods: [bolt11('sat')] } }),
      info({ '4': { methods: [bolt11('sat'), { unit: 'usd' }] } })
    );

    expect(interpretPatch(patch)).toEqual([{ kind: 'other', text: 'added a receiving method' }]);
  });

  it('is still reported when a removal carries no record of what was removed', () => {
    expect(interpretPatch([{ op: 'remove', path: '/nuts/5/methods/0' }])).toEqual([
      { kind: 'other', text: 'dropped a sending method' },
    ]);
  });

  it('is reported beside the named ones when a whole entry arrives', () => {
    const patch = diffMintInfo(info({}), info({ '5': { methods: [bolt11('sat'), { unit: 7 }] } }));

    expect(texts(patch)).toEqual(['added Lightning sending', 'added a sending method']);
  });
});

describe('the unit of a limit change', () => {
  const entry = (at: number, patch: PatchOp[], over: Partial<Entry> = {}): Entry => ({
    mintUrl: 'https://a.example',
    host: 'a.example',
    name: 'A mint',
    at,
    hash: `h${at}`,
    patch,
    summary: [],
    ...over,
  });
  const historyTexts = (entries: Entry[], current: CanonicalMintInfo) =>
    buildMintChangeListItems(
      entries,
      () => current.nuts as Record<string, unknown>
    )[0]!.revisions.map((revision) => revision.phrases.map((p) => p.text));

  // The canonical order is (method, unit): sat is methods/0, usd is methods/1.
  const first = info({
    '4': { methods: [bolt11('sat', { max_amount: 25_000 }), bolt11('usd', { max_amount: 500 })] },
  });
  const raised = info({
    '4': { methods: [bolt11('sat', { max_amount: 100_000 }), bolt11('usd', { max_amount: 500 })] },
  });
  // The sat method goes: usd is now methods/0, where the older change pointed.
  const satDropped = info({ '4': { methods: [bolt11('usd', { max_amount: 500 })] } });

  it('is the unit that method had in that revision, not the one now at its place in the list', () => {
    const history = [
      entry(20, diffMintInfo(raised, satDropped)),
      entry(10, diffMintInfo(first, raised)),
    ];

    expect(historyTexts(history, satDropped)).toEqual([
      ['dropped Lightning receiving'],
      ['raised its receiving limit to 100,000 sats'],
    ]);
  });

  it('is read in the order the changes were recorded, whatever their clocks say', () => {
    // The phone's clock went back between the two: the newer change has the
    // older time. Undoing the sat drop must still come before reading the raise.
    const history = [
      entry(10, diffMintInfo(raised, satDropped)),
      entry(20, diffMintInfo(first, raised)),
    ];

    expect(historyTexts(history, satDropped)).toEqual([
      ['raised its receiving limit to 100,000 sats'],
      ['dropped Lightning receiving'],
    ]);
  });

  it('is left unsaid for revisions older than one too large to keep', () => {
    const history = [entry(20, [], { oversized: true }), entry(10, diffMintInfo(first, raised))];

    expect(historyTexts(history, satDropped)).toEqual([
      [],
      ['raised its receiving limit to 100,000'],
    ]);
  });
});

describe('limits that moved in more than one unit', () => {
  const limit = (bound: 'min' | 'max', from: number, to: number, unit: string): MintChangeFact[] =>
    (['receive', 'send'] as const).map((direction) => ({
      kind: 'limit',
      direction,
      bound,
      from,
      to,
      unit,
      methodIndex: 0,
    }));
  const limitTexts = (facts: MintChangeFact[]) => phraseFacts(facts).map((p) => p.text);

  it('says each unit’s range', () => {
    expect(
      limitTexts([
        ...limit('min', 0, 1, 'sat'),
        ...limit('max', 1_000, 2_000, 'sat'),
        ...limit('min', 0, 500, 'usd'),
        ...limit('max', 10_000, 20_000, 'usd'),
      ])
    ).toEqual(['set its limits to 1 sats–2,000 sats', 'set its limits to $5.00–$200.00']);
  });

  it('never makes one range out of a minimum in one unit and a maximum in another', () => {
    expect(
      limitTexts([...limit('min', 0, 1, 'sat'), ...limit('max', 10_000, 20_000, 'usd')])
    ).toEqual(['raised its limits to 1 sats', 'raised its limits to $200.00']);
  });

  it('never makes one range out of the limits of two different methods', () => {
    const current = info({
      '4': {
        methods: [
          bolt11('sat', { min_amount: 10_000 }),
          { method: 'bolt12', unit: 'sat', max_amount: 5_000 },
        ],
      },
    });
    const before = info({
      '4': {
        methods: [
          bolt11('sat', { min_amount: 1 }),
          { method: 'bolt12', unit: 'sat', max_amount: 50_000 },
        ],
      },
    });

    expect(texts(diffMintInfo(before, current), current.nuts as Record<string, unknown>)).toEqual([
      'raised its receiving limit to 10,000 sats',
      'lowered its receiving limit to 5,000 sats',
    ]);
  });

  it('never makes one range out of limits at two places in the list when their methods are not known', () => {
    expect(
      texts([
        { op: 'replace', path: '/nuts/4/methods/0/min_amount', value: 10_000 },
        { op: 'replace', path: '/nuts/4/methods/1/max_amount', value: 5_000 },
      ])
    ).toEqual(['set its receiving limit to 10,000', 'set its receiving limit to 5,000']);
  });

  it('says every change when one unit has more than one minimum or maximum', () => {
    expect(
      limitTexts([
        ...limit('min', 0, 1, 'sat'),
        ...limit('min', 0, 5_000, 'sat'),
        ...limit('max', 1_000, 2_000, 'sat'),
      ])
    ).toEqual([
      'raised its limits to 1 sats',
      'raised its limits to 5,000 sats',
      'raised its limits to 2,000 sats',
    ]);
  });
});
