/**
 * @jest-environment node
 */

import React from 'react';
import { Platform } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

import { ActionMenuButton } from '@/shared/ui/composed/ActionMenuButton';
import { ButtonHandler } from '@/shared/ui/composed/ButtonHandler';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockLogError = jest.fn();
const mockActionMenuPopup = jest.fn();
const mockActionMenuSheet = jest.fn();

jest.mock('@/shared/lib/popup/popups/actionMenu', () => ({
  actionMenuPopup: (...args: unknown[]) => mockActionMenuPopup(...args),
  // The button re-reads the snapshot to keep an OPEN menu in sync with late
  // availability (see ActionMenuButton). Nothing here opens twice, so a
  // stable empty snapshot is enough.
  getActionMenuSnapshot: () => ({ payload: null, seq: 0 }),
  replaceActionMenuPopup: jest.fn(),
}));

const mockGeneralError = jest.fn();
jest.mock('@/shared/lib/popup/popups/generalError', () => ({
  generalErrorPopup: () => mockGeneralError(),
}));

jest.mock('@/shared/lib/popup/popups/actionMenuSheet', () => ({
  actionMenuSheet: (...args: unknown[]) => mockActionMenuSheet(...args),
}));

jest.mock('@/shared/lib/logger', () => ({
  Log: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  log: {
    error: (...args: unknown[]) => mockLogError(...args),
    warn: jest.fn(),
  },
  storeLog: {
    debug: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  },
  redactError: (error: unknown) => error,
}));

jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | string[]) =>
    // eslint-disable-next-line no-restricted-syntax -- menu rows tint with withAlpha, which needs hex
    Array.isArray(tokens) ? tokens.map(() => '#000000') : '#000000',
}));

jest.mock('@/shared/ui/primitives/Button', () => ({
  Button: (props: Record<string, unknown>) => {
    const ReactActual = jest.requireActual<typeof import('react')>('react');
    return ReactActual.createElement(
      'Button',
      props,
      typeof props.text === 'string' ? props.text : null
    );
  },
}));

jest.mock('@/shared/ui/primitives/View/View', () => ({
  View: ({ children, ...props }: { children?: React.ReactNode }) => {
    const ReactActual = jest.requireActual<typeof import('react')>('react');
    return ReactActual.createElement('View', props, children);
  },
}));

jest.mock('@/shared/ui/primitives/View/HStack', () => ({
  HStack: ({ children, ...props }: { children?: React.ReactNode }) => {
    const ReactActual = jest.requireActual<typeof import('react')>('react');
    return ReactActual.createElement('HStack', props, children);
  },
}));

// The iOS popover draws in the house overlay window; a host element stands in
// so the test can see whether an inline popover is mounted.
jest.mock('@/shared/ui/composed/Sheet', () => ({
  OverlayWindow: ({ children }: { children?: React.ReactNode }) => {
    const ReactActual = jest.requireActual<typeof import('react')>('react');
    return ReactActual.createElement('OverlayWindow', null, children);
  },
}));

jest.mock('react-native-reanimated', () => jest.requireActual('react-native-reanimated/mock'));

jest.mock('assets/icons', () => ({
  __esModule: true,
  default: ({ name, ...props }: { name: string }) => {
    const ReactActual = jest.requireActual<typeof import('react')>('react');
    return ReactActual.createElement('Icon', { testID: `icon-${name}`, ...props });
  },
}));

function findByTestID(renderer: TestRenderer.ReactTestRenderer, testID: string) {
  return renderer.root.find((node) => node.props.testID === testID);
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('menu action failure containment', () => {
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    mockLogError.mockReset();
    mockActionMenuPopup.mockReset();
    mockActionMenuSheet.mockReset();
    mockGeneralError.mockReset();
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (String(args[0]).includes('react-test-renderer is deprecated')) return;
      throw new Error(`Unexpected console.error: ${args.map(String).join(' ')}`);
    });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('contains async failures from ButtonHandler overflow menu actions', async () => {
    let renderer: TestRenderer.ReactTestRenderer;
    const failingCancel = jest.fn(async () => {
      throw new Error('cancel failed');
    });

    await act(async () => {
      renderer = TestRenderer.create(
        <ButtonHandler
          buttons={[
            { testID: 'copy', text: 'Copy', variant: 'primary', onPress: jest.fn() },
            { testID: 'share', text: 'Share', variant: 'secondary', onPress: jest.fn() },
            { testID: 'nfc', text: 'NFC', variant: 'secondary', onPress: jest.fn() },
            {
              testID: 'send-token-cancel-transaction',
              text: 'Cancel transaction',
              variant: 'dangerous',
              onPress: failingCancel,
            },
          ]}
        />
      );
    });

    // The "More" overflow dispatches the FullWindowOverlay-backed
    // actionMenuSheet() lane — NOT actionMenuPopup(), whose host disables FWO
    // and paints UNDER native route modals on iOS. ButtonHandler footers live
    // inside route modals (e.g. SendTokenScreen opened from history), so
    // the popup lane renders the menu invisibly behind the modal.
    act(() => {
      findByTestID(renderer!, 'more-button').props.onPress();
    });
    expect(mockActionMenuPopup).not.toHaveBeenCalled();
    expect(mockActionMenuSheet).toHaveBeenCalledTimes(1);
    const payload = mockActionMenuSheet.mock.calls[0][0] as {
      buttons: { testID?: string; onPress: () => void }[];
    };
    const cancel = payload.buttons.find((b) => b.testID === 'send-token-cancel-transaction');
    act(() => {
      cancel?.onPress();
    });
    await flushMicrotasks();

    expect(failingCancel).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith('ui.button_handler.menu_action_failed', {
      testID: 'send-token-cancel-transaction',
      error: 'cancel failed',
    });
    // The sheet has closed by now: the failure reaches the user.
    expect(mockGeneralError).toHaveBeenCalledTimes(1);
  });

  it('tells the user when an inline footer button action fails', async () => {
    let renderer: TestRenderer.ReactTestRenderer;
    const failingCopy = jest.fn(async () => {
      throw new Error('mint unreachable');
    });
    await act(async () => {
      renderer = TestRenderer.create(
        <ButtonHandler
          buttons={[{ testID: 'copy', text: 'Copy', variant: 'primary', onPress: failingCopy }]}
        />
      );
    });
    await act(async () => {
      await findByTestID(renderer!, 'copy').props.onPress();
    });
    expect(failingCopy).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith('ui.button_handler.action_failed', {
      testID: 'copy',
      error: 'mint unreachable',
    });
    expect(mockGeneralError).toHaveBeenCalledTimes(1);
  });

  it('tells the user when the primary half of a split button fails', async () => {
    let renderer: TestRenderer.ReactTestRenderer;
    const failingDefault = jest.fn(async () => {
      throw new Error('mint unreachable');
    });
    await act(async () => {
      renderer = TestRenderer.create(
        <ActionMenuButton
          label="Next"
          testID="amount-next"
          variants={[{ id: 'lightning', label: 'as Lightning', onPress: failingDefault }]}
        />
      );
    });
    await act(async () => {
      const primary = renderer!.root.findAll(
        (node) => node.props.testID === 'amount-next' && typeof node.props.onPress === 'function'
      )[0]!;
      await primary.props.onPress();
    });
    expect(failingDefault).toHaveBeenCalledTimes(1);
    expect(mockGeneralError).toHaveBeenCalledTimes(1);
  });

  it('asks the overflow sheet to start an action only after it has closed, when the action says so', async () => {
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <ButtonHandler
          buttons={[
            { testID: 'copy', text: 'Copy', variant: 'primary', onPress: jest.fn() },
            { testID: 'share', text: 'Share', variant: 'secondary', onPress: jest.fn() },
            {
              testID: 'nfc',
              text: 'NFC',
              variant: 'secondary',
              onPress: jest.fn(),
              startsAfterSheetCloses: true,
            },
            { testID: 'status', text: 'Check Status', variant: 'secondary', onPress: jest.fn() },
          ]}
        />
      );
    });
    act(() => {
      findByTestID(renderer!, 'more-button').props.onPress();
    });
    const payload = mockActionMenuSheet.mock.calls[0][0] as {
      buttons: { testID?: string; startAfterClose?: boolean }[];
    };
    expect(payload.buttons.map((b) => [b.testID, b.startAfterClose === true])).toEqual([
      ['nfc', true],
      ['status', false],
    ]);
  });

  it('tucks a supporting action behind the dots when two others are showing', async () => {
    const details = { testID: 'details', text: 'Details', variant: 'secondary' as const };
    const copy = { testID: 'copy', text: 'Copy', variant: 'primary' as const, onPress: jest.fn() };
    const share = {
      testID: 'share',
      text: 'Share',
      variant: 'secondary' as const,
      onPress: jest.fn(),
    };
    const openDetails = jest.fn();
    let renderer: TestRenderer.ReactTestRenderer;

    // Written first, but it is the supporting one: Copy and Share take the row.
    await act(async () => {
      renderer = TestRenderer.create(
        <ButtonHandler
          buttons={[{ ...details, onPress: openDetails, prefersOverflow: true }, copy, share]}
        />
      );
    });
    expect(renderer!.root.findAllByProps({ testID: 'details' })).toHaveLength(0);
    mockActionMenuSheet.mockClear();
    act(() => {
      findByTestID(renderer!, 'more-button').props.onPress();
    });
    const payload = mockActionMenuSheet.mock.calls[0][0] as {
      buttons: { testID?: string; onPress: () => void }[];
    };
    expect(payload.buttons.map((button) => button.testID)).toEqual(['details']);

    // With only one other button there is a free slot, and it takes it.
    await act(async () => {
      renderer!.update(
        <ButtonHandler
          buttons={[{ ...details, onPress: openDetails, prefersOverflow: true }, copy]}
        />
      );
    });
    expect(renderer!.root.findAllByProps({ testID: 'more-button' })).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ testID: 'details' }).length).toBeGreaterThan(0);
  });

  it('contains async failures from ActionMenuButton menu variants', async () => {
    let renderer: TestRenderer.ReactTestRenderer;
    const failingVariant = jest.fn(async () => {
      throw new Error('variant failed');
    });

    await act(async () => {
      renderer = TestRenderer.create(
        <ActionMenuButton
          label="Copy"
          testID="copy-token"
          variants={[
            { id: 'text', label: 'as Text', onPress: jest.fn() },
            { id: 'emoji', label: 'as Emoji', onPress: failingVariant },
          ]}
        />,
        // The popover measures its 1x1 anchor in the window when the chevron
        // opens it (react-native-web reads the host node's bounding rect).
        {
          createNodeMock: () => ({
            nodeType: 1,
            getBoundingClientRect: () => ({ left: 300, top: 700, width: 1, height: 1 }),
            addEventListener: () => {},
            removeEventListener: () => {},
          }),
        }
      );
    });

    // The popover is mounted only once the chevron opens it.
    expect(renderer!.root.findAllByProps({ testID: 'copy-token-menu-emoji' })).toHaveLength(0);
    await act(async () => {
      findByTestID(renderer!, 'copy-token-menu').props.onPress();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(findAllByType(renderer!, 'OverlayWindow')).toHaveLength(1);

    const variantItem = findByTestID(renderer!, 'copy-token-menu-emoji');
    act(() => {
      variantItem.props.onPress();
    });
    await flushMicrotasks();

    // A pick closes the popover before the variant runs.
    expect(findAllByType(renderer!, 'OverlayWindow')).toHaveLength(0);
    expect(mockActionMenuPopup).not.toHaveBeenCalled();

    expect(failingVariant).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith('ui.action_menu.menu_action_failed', {
      testID: 'copy-token-menu-emoji',
      variantId: 'emoji',
      error: 'variant failed',
    });
    // The popover has closed: the failure reaches the user.
    expect(mockGeneralError).toHaveBeenCalledTimes(1);
  });

  it('routes the default popover through the global host on Android (no inline Menu)', async () => {
    // The inline popover races heroui's async measure() and can fail to open on
    // Android, so ActionMenuButton routes every menu through actionMenuPopup()
    // there regardless of the (default) popover presentation. Guards the open
    // path that the user reported as "inconsistently opens" on Android.
    const original = Platform.OS;
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    try {
      let renderer: TestRenderer.ReactTestRenderer;
      const failingVariant = jest.fn(async () => {
        throw new Error('variant failed');
      });

      await act(async () => {
        renderer = TestRenderer.create(
          <ActionMenuButton
            label="Copy"
            testID="copy-token"
            menuTitle="Select option"
            variants={[
              { id: 'text', label: 'as Text', onPress: jest.fn() },
              { id: 'emoji', label: 'as Emoji', onPress: failingVariant },
            ]}
          />
        );
      });

      // No inline popover is mounted on Android — the racy surface is gone.
      expect(findAllByType(renderer!, 'OverlayWindow')).toHaveLength(0);
      expect(renderer!.root.findAllByProps({ testID: 'copy-token-menu-emoji' })).toHaveLength(0);

      // Pressing the chevron dispatches the global action-menu host instead.
      act(() => {
        findByTestID(renderer!, 'copy-token-menu').props.onPress();
      });
      expect(mockActionMenuPopup).toHaveBeenCalledTimes(1);
      expect(findAllByType(renderer!, 'OverlayWindow')).toHaveLength(0);
      const payload = mockActionMenuPopup.mock.calls[0][0] as {
        title: string;
        buttons: { testID?: string; onPress: () => void }[];
      };
      expect(payload.title).toBe('Select option');

      // Async item failures stay contained even through the global host.
      const emoji = payload.buttons.find((b) => b.testID === 'copy-token-menu-emoji');
      act(() => {
        emoji?.onPress();
      });
      await flushMicrotasks();
      expect(failingVariant).toHaveBeenCalledTimes(1);
      expect(mockLogError).toHaveBeenCalledWith('ui.action_menu.menu_action_failed', {
        testID: 'copy-token-menu-emoji',
        variantId: 'emoji',
        error: 'variant failed',
      });
      expect(mockGeneralError).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(Platform, 'OS', { configurable: true, value: original });
    }
  });
});

function findAllByType(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll((node) => node.type === type, { deep: true });
}
