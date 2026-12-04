/**
 * @jest-environment node
 *
 * The mint switches under Advanced on the receive screen's Cashu request,
 * when a saved exclusion covers every mint (the one mint left on was removed
 * later). The request then advertises every mint and every switch shows on;
 * the saved exclusions are cleared so that a switch does what it shows.
 *
 * The real card, selection and mint store run; the card's building blocks are
 * host elements.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { CreqCustomizationCard } from '@/features/receive/components/CreqCustomizationCard';
import {
  deriveCreqMintSelection,
  type CreqMintCandidate,
} from '@/features/receive/lib/creqMintSelection';
import { useMintStore } from '@/shared/stores/profile/mintStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockHost(name: string) {
  return (props: Record<string, unknown>) => {
    const R = jest.requireActual<typeof import('react')>('react');
    return R.createElement(name, props, props.children as React.ReactNode);
  };
}
jest.mock('@/shared/lib/cashu/profileScopedStorage', () => ({
  createProfileScopedStorage: () => ({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }),
}));
jest.mock('@/shared/lib/logger', () => {
  const quiet = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const named: Record<string, unknown> = { redactError: (error: unknown) => error };
  return new Proxy(named, { get: (target, key: string) => (key in target ? target[key] : quiet) });
});
jest.mock('@/shared/lib/popup', () => ({ copyToClipboard: jest.fn() }));
jest.mock('@/shared/lib/qr', () => ({ MAX_QR_DATA_LENGTH: 1000 }));
jest.mock('@/assets/icons', () => ({ __esModule: true, default: mockHost('Icon') }));
jest.mock('@/shared/ui/composed/ListGroup', () => ({
  ListGroup: Object.assign(mockHost('ListGroup'), {
    Item: mockHost('Item'),
    ItemPrefix: mockHost('ItemPrefix'),
    ItemContent: mockHost('ItemContent'),
    ItemTitle: mockHost('ItemTitle'),
    ItemDescription: mockHost('ItemDescription'),
    ItemSuffix: mockHost('ItemSuffix'),
  }),
  Separator: mockHost('Separator'),
}));
jest.mock('@/shared/ui/primitives/PressableFeedback', () => ({
  PressableFeedback: Object.assign(mockHost('Pressable'), {
    Scale: mockHost('Scale'),
    Ripple: mockHost('Ripple'),
  }),
}));
jest.mock('@/shared/ui/primitives/Switch', () => ({ Switch: mockHost('Switch') }));
jest.mock('@/shared/ui/composed/Surface', () => ({ Surface: mockHost('Surface') }));
jest.mock('@/shared/ui/composed/CopyRequestCard', () => ({ CopyRequestRow: mockHost('CopyRow') }));
jest.mock('@/shared/ui/composed/Section', () => ({ Section: mockHost('Section') }));
jest.mock('@/shared/ui/composed/MintIcon', () => ({ MintIcon: mockHost('MintIcon') }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: mockHost('View') }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: mockHost('Text') }));

const mint = (host: string): CreqMintCandidate => ({
  mintUrl: `https://${host}.mint.example`,
  mintInfo: { name: host },
});
const A = mint('a');
const B = mint('b');
const C = mint('c');
const MINTS = [A, B, C];

/** The card wired as the receive screen's Cashu tab wires it, with the P2PK lock off. */
function StandingRequest() {
  const excluded = useMintStore((state) => state.creqExcludedMints);
  const setCreqMintExcluded = useMintStore((state) => state.setCreqMintExcluded);
  const selection = deriveCreqMintSelection({
    mints: MINTS,
    excluded,
    p2pkLockActive: false,
    maxAdvertised: 5,
  });
  return (
    <CreqCustomizationCard
      encodedRequest={`creq:${selection.displayMints.join(',')}`}
      muted="grey"
      mintSelection={selection}
      p2pkLockOn={false}
      onP2pkLockChange={() => {}}
      onMintToggle={(mintUrl, advertise) => setCreqMintExcluded(mintUrl, !advertise)}
    />
  );
}

let renderer: TestRenderer.ReactTestRenderer;
const switchFor = (candidate: CreqMintCandidate) =>
  renderer.root.findByProps({ testID: `receive-creq-mint-${candidate.mintUrl}` });
const switchesOn = () => MINTS.map((candidate) => switchFor(candidate).props.isSelected);
const advertised = () =>
  renderer.root.findByProps({ testID: 'receive-creq-copy' }).props.parts[0].value;

async function open(excluded: CreqMintCandidate[]) {
  useMintStore.setState({
    creqExcludedMints: Object.fromEntries(excluded.map((candidate) => [candidate.mintUrl, true])),
  });
  await act(async () => {
    renderer = TestRenderer.create(<StandingRequest />);
  });
  act(() => {
    renderer.root.findByProps({ testID: 'receive-creq-advanced' }).props.onPress();
  });
}

afterEach(() => {
  act(() => renderer?.unmount());
});

it('clears saved exclusions that cover every mint, so the switches work again', async () => {
  await open([A, B, C]);

  expect(useMintStore.getState().creqExcludedMints).toEqual({});
  expect(switchesOn()).toEqual([true, true, true]);

  act(() => {
    switchFor(B).props.onSelectedChange(false);
  });

  expect(switchesOn()).toEqual([true, false, true]);
  expect(advertised()).toBe(`creq:${A.mintUrl},${C.mintUrl}`);
  expect(useMintStore.getState().creqExcludedMints).toEqual({ [B.mintUrl]: true });
});

it('leaves saved exclusions alone while one mint is still on', async () => {
  await open([A, B]);

  expect(useMintStore.getState().creqExcludedMints).toEqual({
    [A.mintUrl]: true,
    [B.mintUrl]: true,
  });
  expect(switchesOn()).toEqual([false, false, true]);
});
