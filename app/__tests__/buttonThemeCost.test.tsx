/** @jest-environment node */
import { StyleSheet } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

import { Button } from '@/shared/ui/primitives/Button';
import { Text } from '@/shared/ui/primitives/Text';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/* eslint-disable no-restricted-syntax -- parseable theme fixture colors */
const COLORS: Record<string, string> = {
  foreground: '#111111',
  surface: '#222222',
  muted: '#333333',
  danger: '#444444',
};
/* eslint-enable no-restricted-syntax */
const requested: string[] = [];
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | string[]) => {
    const list = Array.isArray(tokens) ? tokens : [tokens];
    requested.push(...list);
    // eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
    const colors = list.map((token) => COLORS[token] ?? '#555555');
    return Array.isArray(tokens) ? colors : colors[0];
  },
}));
jest.mock('@/shared/lib/version', () => ({
  supportsBlur: () => false,
  supportsLiquidGlass: () => false,
  liquidGlassModifiers: <T,>(...modifiers: T[]) => modifiers,
}));
jest.mock('@/shared/lib/logger', () => ({ log: { warn: jest.fn() } }));
jest.mock('expo-blur', () => ({ BlurView: 'BlurView' }));
jest.mock('@/shared/ui/primitives/Haptics', () => ({
  ...jest.requireActual('@/shared/ui/primitives/Haptics'),
  EnhancedHaptics: {},
}));

function render(variant: 'primary' | 'secondary' | 'dangerous' | 'underline') {
  requested.length = 0;
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<Button variant={variant} text="Pay" onPress={() => {}} />);
  });
  const label = renderer.root.findByType(Text);
  return {
    textColor: StyleSheet.flatten(label.props.style)?.color ?? label.props.color,
    label,
    tokens: [...requested],
  };
}

describe('button label colour', () => {
  it.each([
    ['primary', COLORS.surface],
    ['secondary', COLORS.foreground],
    ['dangerous', COLORS.foreground],
    ['underline', COLORS.muted],
  ] as const)('%s draws its label in %s', (variant, color) => {
    expect(render(variant).label.props.color).toBe(color);
  });
});

describe('the cost of a button', () => {
  it.each(['primary', 'secondary', 'dangerous', 'underline'] as const)(
    'asks the theme for at most the paint, the label and one variant token for %s',
    (variant) => {
      expect(render(variant).tokens.length).toBeLessThanOrEqual(4);
    }
  );
});
