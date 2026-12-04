/**
 * @jest-environment node
 */

import React from 'react';
import { StyleSheet } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import type { HistoryEntry } from '@cashu/coco-core';
import { HistoryEntryTimeline } from '@/features/transactions/components/detail/timeline';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

jest.mock('@/shared/hooks/useVisualActivityEffect', () => ({
  useVisualActivityEffect: (effect: () => void | (() => void)) => {
    const ReactActual = jest.requireActual<typeof import('react')>('react');
    ReactActual.useEffect(effect, [effect]);
  },
}));

jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | string[]) =>
    Array.isArray(tokens) ? tokens.map((token) => token) : tokens,
}));

jest.mock('@/shared/lib/version', () => ({
  supportsBlur: () => false,
  supportsLiquidGlass: () => false,
  liquidGlassModifiers: <T,>(...modifiers: T[]) => modifiers,
}));

jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: jest.fn((color: string) => color),
}));

const mockMeltCountdown = jest.fn(
  (_quote: { expiry: number }, _now: number): string | null => null
);
jest.mock('@/shared/lib/utils', () => ({
  meltQuoteExpired: () => false,
  getMeltQuoteTimeUntilExpiry: (quote: { expiry: number }, now: number) =>
    mockMeltCountdown(quote, now),
  getTimeUntilUnlock: () => null,
  mintHistoryEntryExpired: jest.fn(() => false),
  getMintHistoryEntryTimeUntilExpiry: () => null,
}));

jest.mock('@/shared/lib/date', () => ({
  formatDate: () => '2026-05-22',
}));

jest.mock('@/shared/lib/logger', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const logger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };

  return {
    Log: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
    log: logger,
    cashuLog: logger,
    paymentLog: logger,
  };
});

jest.mock('@/shared/ui/composed/Surface', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');

  return {
    Surface: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement(View, null, children),
  };
});

jest.mock('@/shared/blocks/status', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const { mapCheckpointStatusToIndicator } = jest.requireActual<
    typeof import('@/shared/blocks/status/mapCheckpointStatus')
  >('@/shared/blocks/status/mapCheckpointStatus');

  return {
    LoadingIndicator: (props: {
      phase?: string;
      result?: string;
      confirmationProgress?: unknown;
      segmentedInProgress?: boolean;
      strokeWidthPx?: number;
      pendingColor?: string;
    }) =>
      ReactActual.createElement('LoadingIndicatorMock', {
        testID: `indicator-${props.phase}-${props.result}`,
        confirmationProgress: props.confirmationProgress,
        segmentedInProgress: props.segmentedInProgress,
        strokeWidthPx: props.strokeWidthPx,
        pendingColor: props.pendingColor,
      }),
    mapCheckpointStatusToIndicator,
  };
});

jest.mock('react-native-reanimated', () => {
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  const easingFn = (value: number) => value;
  const entering: Record<string, unknown> = {};
  entering.duration = () => entering;
  entering.delay = () => entering;

  return {
    __esModule: true,
    default: {
      View,
      createAnimatedComponent: <P extends object>(Component: React.ComponentType<P>) => Component,
    },
    Easing: {
      cubic: easingFn,
      out: <T,>(fn: T) => fn,
    },
    FadeIn: {
      duration: () => entering,
      delay: () => entering,
    },
    FadeOut: {
      duration: () => entering,
      delay: () => entering,
    },
    useSharedValue: <T,>(value: T) => {
      const shared = {
        value,
        get: () => shared.value,
        set: (next: T) => {
          shared.value = next;
        },
      };
      return shared;
    },
    useAnimatedProps: <T extends object>(factory: () => T) => factory(),
    withDelay: <T,>(_delayMs: number, value: T) => value,
    withTiming: <T,>(value: T) => value,
  };
});

jest.mock('react-native-svg', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');

  const createSvgHost =
    (name: string) =>
    ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
      ReactActual.createElement(name, props, children);

  return {
    __esModule: true,
    default: createSvgHost('Svg'),
    Svg: createSvgHost('Svg'),
    Rect: createSvgHost('Rect'),
    Defs: createSvgHost('Defs'),
    LinearGradient: createSvgHost('LinearGradient'),
    Stop: createSvgHost('Stop'),
  };
});

type JsonNode = ReturnType<TestRenderer.ReactTestRenderer['toJSON']>;
let consoleErrorSpy: jest.SpyInstance;

function collectNodesByTestID(
  node: JsonNode,
  testID: string,
  matches: JsonNode[] = []
): JsonNode[] {
  if (!node || typeof node === 'string') return matches;
  if (Array.isArray(node)) {
    node.forEach((child) => collectNodesByTestID(child, testID, matches));
    return matches;
  }
  if (node.props?.testID === testID || node.props?.['data-testid'] === testID) {
    matches.push(node);
  }
  node.children?.forEach((child) => collectNodesByTestID(child as JsonNode, testID, matches));
  return matches;
}

function collectNodesByTestIDPrefix(
  node: JsonNode,
  prefix: string,
  matches: JsonNode[] = []
): JsonNode[] {
  if (!node || typeof node === 'string') return matches;
  if (Array.isArray(node)) {
    node.forEach((child) => collectNodesByTestIDPrefix(child, prefix, matches));
    return matches;
  }
  const testID = node.props?.testID ?? node.props?.['data-testid'];
  if (typeof testID === 'string' && testID.startsWith(prefix)) {
    matches.push(node);
  }
  node.children?.forEach((child) => collectNodesByTestIDPrefix(child as JsonNode, prefix, matches));
  return matches;
}

function sendEntry(state: string): HistoryEntry {
  return {
    id: 'send-entry',
    source: 'legacy',
    legacyHistoryId: 'send-entry',
    type: 'send',
    createdAt: 1_779_430_133,
    updatedAt: 1_779_430_133,
    mintUrl: 'https://mint.example',
    unit: 'sat',
    state,
    amount: 21,
  } as unknown as HistoryEntry;
}

const unpaidMintEntry = {
  id: 'mint-entry',
  source: 'legacy',
  legacyHistoryId: 'mint-entry',
  type: 'mint',
  createdAt: 1_779_430_133,
  updatedAt: 1_779_430_133,
  mintUrl: 'https://mint.example',
  unit: 'sat',
  paymentRequest: 'lnbc1test',
  quoteId: 'quote-id',
  state: 'UNPAID',
  amount: 21,
} as unknown as HistoryEntry;

const onchainUnpaidMintEntry = {
  ...unpaidMintEntry,
  id: 'mint-onchain-entry',
  legacyHistoryId: 'mint-onchain-entry',
  paymentRequest: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
  metadata: {
    method: 'onchain',
    onchainAddress: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
  },
} as unknown as HistoryEntry;

describe('HistoryEntryTimeline connector rail', () => {
  beforeEach(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (String(args[0]).includes('react-test-renderer is deprecated')) return;
      throw new Error(`Unexpected console.error: ${args.map(String).join(' ')}`);
    });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    jest.clearAllMocks();
  });

  it('renders connector rails as fixed-size SVG lines', () => {
    let renderer: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(<HistoryEntryTimeline historyEntry={unpaidMintEntry} />);
    });

    const lines = collectNodesByTestID(renderer!.toJSON(), 'history-entry-timeline-line');

    // Invoice created → waiting for payment: two rows, one rail between them.
    expect(lines).toHaveLength(1);

    // Every dot's ring/segment strokes match the 3px connector rail width.
    const indicators = collectNodesByTestIDPrefix(renderer!.toJSON(), 'indicator-');
    expect(indicators.length).toBeGreaterThan(0);
    indicators.forEach((indicator) => {
      const props =
        indicator && typeof indicator !== 'string' && !Array.isArray(indicator)
          ? indicator.props
          : null;
      expect(props?.strokeWidthPx).toBe(3);
      // Pending strokes share the rail's unfilled track color (theme `muted`).
      expect(props?.pendingColor).toBe('muted');
    });

    lines.forEach((line) => {
      expect(
        line && typeof line !== 'string' && !Array.isArray(line) ? line.props.width : null
      ).toBe(3);
      expect(
        line && typeof line !== 'string' && !Array.isArray(line) ? line.props.height : null
      ).toBe(50);
      const style = StyleSheet.flatten(
        line && typeof line !== 'string' && !Array.isArray(line) ? line.props.style : undefined
      );
      expect(style).toEqual(expect.objectContaining({ marginVertical: 4 }));
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('does not run Lightning expiry checks for legacy-shaped onchain rows', () => {
    const utils = jest.requireMock('@/shared/lib/utils') as {
      mintHistoryEntryExpired: jest.Mock;
    };
    let renderer: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(
        <HistoryEntryTimeline historyEntry={onchainUnpaidMintEntry} />
      );
    });

    expect(utils.mintHistoryEntryExpired).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
  });

  it('top-aligns label blocks identically for every step type', () => {
    let renderer: TestRenderer.ReactTestRenderer;

    // Unpaid mint: a finished row (label + timestamp) and the open slot
    // (label + sublabel). Both label blocks must share one marginTop so a row
    // changing tense never nudges its label.
    act(() => {
      renderer = TestRenderer.create(<HistoryEntryTimeline historyEntry={unpaidMintEntry} />);
    });

    const negativeMarginTops: number[] = [];
    const walk = (node: JsonNode) => {
      if (!node || typeof node === 'string') return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      const style = StyleSheet.flatten(node.props?.style);
      // This environment renders styles as CSS strings ("-3px"); parse both.
      const marginTop = style?.marginTop != null ? parseFloat(String(style.marginTop)) : NaN;
      if (Number.isFinite(marginTop) && marginTop < 0) {
        negativeMarginTops.push(marginTop);
      }
      node.children?.forEach((child) => walk(child as JsonNode));
    };
    walk(renderer!.toJSON());

    expect(negativeMarginTops).toHaveLength(2);
    expect(new Set(negativeMarginTops)).toEqual(new Set([-3]));

    act(() => {
      renderer.unmount();
    });
  });

  it('transitions rows in place on rollback with an animated gradient rail', () => {
    let renderer: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(<HistoryEntryTimeline historyEntry={sendEntry('pending')} />);
    });
    expect(collectNodesByTestIDPrefix(renderer!.toJSON(), 'indicator-')).toHaveLength(2);

    // Rollback lands in the open slot: no row is added or removed. Rows are
    // keyed by slot, so the second row's indicator TRANSITIONS to
    // done/reverted (playing the draw-in) instead of remounting.
    act(() => {
      renderer.update(<HistoryEntryTimeline historyEntry={sendEntry('rolledBack')} />);
    });
    const indicators = collectNodesByTestIDPrefix(renderer!.toJSON(), 'indicator-');
    expect(indicators).toHaveLength(2);
    expect(collectNodesByTestID(renderer!.toJSON(), 'indicator-done-reverted')).toHaveLength(1);

    // The rolled-back rail animates its fill like a success rail: a muted base
    // rect plus a growing gradient fill rect — not a static gradient.
    const lines = collectNodesByTestID(renderer!.toJSON(), 'history-entry-timeline-line');
    expect(lines).toHaveLength(1);
    const line = lines[0];
    const lineChildren =
      line && typeof line !== 'string' && !Array.isArray(line) ? (line.children ?? []) : [];
    const rects = lineChildren.filter(
      (child) => child && typeof child !== 'string' && child.type === 'Rect'
    );
    expect(rects).toHaveLength(2);
    const hasGradientFill = rects.some(
      (rect) => rect && typeof rect !== 'string' && String(rect.props.fill).startsWith('url(#')
    );
    expect(hasGradientFill).toBe(true);

    act(() => {
      renderer.unmount();
    });
  });

  it('passes confirmation progress only to the onchain payment-received indicator', () => {
    const progress = {
      hasPayment: true,
      hasUnconfirmedPayment: false,
      receivedSats: 21,
      currentConfirmations: 2,
      requiredConfirmations: 6,
      isSatisfied: false,
    };
    let renderer: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(
        <HistoryEntryTimeline
          historyEntry={onchainUnpaidMintEntry}
          onchainConfirmationProgress={progress}
        />
      );
    });

    const indicators = collectNodesByTestIDPrefix(renderer!.toJSON(), 'indicator-');
    const progressIndicators = indicators.filter(
      (indicator) =>
        indicator &&
        typeof indicator !== 'string' &&
        !Array.isArray(indicator) &&
        indicator.props.confirmationProgress != null
    );

    expect(progressIndicators).toHaveLength(1);
    const paidIndicator =
      progressIndicators[0] &&
      typeof progressIndicators[0] !== 'string' &&
      !Array.isArray(progressIndicators[0])
        ? progressIndicators[0]
        : null;
    expect(paidIndicator?.props.confirmationProgress).toEqual({
      currentConfirmations: 2,
      requiredConfirmations: 6,
    });
    expect(paidIndicator?.props.segmentedInProgress).toBe(true);

    act(() => {
      renderer.unmount();
    });
  });

  it('draws no confirmation ring before a deposit has been seen', () => {
    let renderer: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(
        <HistoryEntryTimeline
          historyEntry={onchainUnpaidMintEntry}
          onchainConfirmationProgress={{
            hasPayment: false,
            hasUnconfirmedPayment: false,
            receivedSats: 0,
            currentConfirmations: null,
            requiredConfirmations: 3,
            isSatisfied: false,
          }}
        />
      );
    });

    const indicators = collectNodesByTestIDPrefix(renderer!.toJSON(), 'indicator-');
    const progressIndicators = indicators.filter(
      (indicator) =>
        indicator &&
        typeof indicator !== 'string' &&
        !Array.isArray(indicator) &&
        indicator.props.confirmationProgress != null
    );

    // The open slot is "waiting for deposit". The ring belongs to the
    // confirming row, which does not exist until there is something to count.
    expect(indicators).toHaveLength(2);
    expect(progressIndicators).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it("starts the countdown's clock again for another payment on the same card", () => {
    jest.useFakeTimers();
    const at = 1_800_000_000_000;
    jest.setSystemTime(at);
    // The badge reads the countdown's own clock.
    mockMeltCountdown.mockImplementation(
      (quote, now) => `${Math.round((quote.expiry * 1000 - now) / 60_000)}m`
    );
    const melt = (id: string) =>
      ({
        id,
        type: 'melt',
        source: 'operation',
        operationId: id,
        quoteId: `quote-${id}`,
        state: 'UNPAID',
        amount: 40,
        unit: 'sat',
        mintUrl: 'https://mint.example',
        createdAt: at,
        updatedAt: at,
      }) as unknown as HistoryEntry;
    const quote = (expiresInMin: number) => {
      const row: unknown = { expiry: Math.floor(Date.now() / 1000) + expiresInMin * 60 };
      return row as React.ComponentProps<typeof HistoryEntryTimeline>['meltQuote'];
    };
    const badge = (renderer: TestRenderer.ReactTestRenderer) =>
      JSON.stringify(renderer.toJSON()).match(/"(\d+m)"/)?.[1];
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <HistoryEntryTimeline historyEntry={melt('a')} meltQuote={quote(30)} />
      );
    });
    expect(badge(renderer)).toBe('30m');
    // Ten minutes on, with no tick in between, the card is handed payment B.
    jest.setSystemTime(at + 10 * 60_000);
    act(() => {
      renderer.update(<HistoryEntryTimeline historyEntry={melt('b')} meltQuote={quote(5)} />);
    });
    expect(badge(renderer)).toBe('5m');
    act(() => renderer.unmount());
    mockMeltCountdown.mockReset();
    jest.useRealTimers();
  });
});
