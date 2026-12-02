/**
 * @jest-environment node
 *
 * An action-menu sheet item closes the sheet before its action runs, so a
 * slow action (redeem, pay, recover) never holds the sheet on screen; an
 * item marked `keepOpen` leaves it up, and the close is not a dismiss.
 */
import TestRenderer, { act } from 'react-test-renderer';

import { ActionMenuSheetContent } from '@/shared/lib/popup/popups/actionMenuSheet';
import type { ActionSheetPayloads } from '@/shared/lib/popup/actionSheetTypes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

jest.mock('@/shared/lib/logger', () => {
  const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  return { log: logger, storeLog: logger, redactError: (error: unknown) => error };
});
jest.mock('@/shared/lib/popup/popups/sheetMenuRow', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const passthrough = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);
  return {
    MenuItem: (props: Record<string, unknown>) =>
      ReactActual.createElement('MenuItem', props, props.children as React.ReactNode),
    MenuRowTint: passthrough,
    MenuTitle: passthrough,
    SheetMenuRowContent: () => null,
  };
});
jest.mock('assets/icons', () => () => null);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const mockStaticPopup = jest.fn();
jest.mock('@/shared/lib/popup/popups/generalError', () => ({
  generalErrorPopup: () => mockStaticPopup('general-error'),
}));

type Button = {
  testID: string;
  text: string;
  onPress: () => Promise<void>;
  keepOpen?: boolean;
  startAfterClose?: boolean;
};

/** Each step in order: `close` asked for, an action `start:<id>`. */
let steps: string[] = [];
beforeEach(() => {
  steps = [];
  mockStaticPopup.mockClear();
});

function mount(buttons: Button[]) {
  const close = jest.fn(() => void steps.push('close'));
  const onDismiss = jest.fn();
  const closed: (() => void)[] = [];
  const whenClosed = jest.fn((run: () => void) => void closed.push(run));
  const payload: ActionSheetPayloads['action-menu'] = { title: 'Pay', buttons, onDismiss };
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(
      <ActionMenuSheetContent
        payload={payload}
        close={close}
        whenClosed={whenClosed}
        setFooterConfig={jest.fn()}
      />
    );
  });
  const press = (testID: string) =>
    act(() => {
      tree.root.findByProps({ testID }).props.onPress();
    });
  /** The sheet's exit animation lands. */
  const finishClosing = () => act(() => closed.splice(0).forEach((run) => run()));
  return { tree, close, onDismiss, press, finishClosing };
}

/** An action that records when it starts and waits for `gate`. */
const action = (id: string, gate: Promise<void> = Promise.resolve()) =>
  jest.fn(() => {
    steps.push(`start:${id}`);
    return gate;
  });

it('asks the sheet to close before the item action starts, and does not wait for it', async () => {
  const gate = deferred();
  const onPress = action('redeem', gate.promise);
  const { tree, close, onDismiss, press } = mount([{ testID: 'redeem', text: 'Redeem', onPress }]);

  press('redeem');
  expect(steps).toEqual(['close', 'start:redeem']);

  await act(async () => gate.resolve());
  expect(close).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
  expect(onDismiss).not.toHaveBeenCalled();
});

it('runs at most one action per open, however many taps land while it closes', () => {
  const redeem = action('redeem');
  const share = action('share');
  const { tree, press } = mount([
    { testID: 'redeem', text: 'Redeem', onPress: redeem },
    { testID: 'share', text: 'Share', onPress: share },
  ]);
  press('redeem');
  press('redeem');
  press('share');
  expect(redeem).toHaveBeenCalledTimes(1);
  expect(share).not.toHaveBeenCalled();
  act(() => tree.unmount());
});

it('starts a startAfterClose action only once the sheet has finished closing', () => {
  const nfc = action('nfc');
  const { tree, press, finishClosing } = mount([
    { testID: 'nfc', text: 'NFC', onPress: nfc, startAfterClose: true },
  ]);
  press('nfc');
  expect(steps).toEqual(['close']);
  finishClosing();
  expect(steps).toEqual(['close', 'start:nfc']);
  act(() => tree.unmount());
});

it('an action that fails after its sheet closed reaches the user as the error popup', async () => {
  const onPress = jest.fn(async () => {
    throw new Error('mint unreachable');
  });
  const { tree, press } = mount([{ testID: 'redeem', text: 'Redeem', onPress }]);
  press('redeem');
  await act(async () => Promise.resolve());
  expect(mockStaticPopup).toHaveBeenCalledWith('general-error');
  act(() => tree.unmount());
});

it('leaves a keepOpen item sheet up', async () => {
  const onPress = jest.fn(async () => undefined);
  const { tree, close, press } = mount([{ testID: 'swap', text: 'More', onPress, keepOpen: true }]);
  press('swap');
  await act(async () => Promise.resolve());
  expect(onPress).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  act(() => tree.unmount());
});

it('keeps answering taps on a keepOpen sheet, and reports its later swipe-dismiss', async () => {
  const onPress = jest.fn(async () => undefined);
  const { tree, onDismiss, press } = mount([
    { testID: 'swap', text: 'More', onPress, keepOpen: true },
  ]);
  press('swap');
  await act(async () => Promise.resolve());
  press('swap');
  await act(async () => Promise.resolve());
  expect(onPress).toHaveBeenCalledTimes(2);
  act(() => tree.unmount());
  expect(onDismiss).toHaveBeenCalledTimes(1);
});
