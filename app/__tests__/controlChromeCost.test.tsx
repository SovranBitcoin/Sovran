/** @jest-environment node */
import type { ViewStyle } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

import { useControlChrome } from '@/shared/styles/appStyle';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The theme answers with the token's own name, so a colour shows which token drew it.
let mockLookups: string[][] = [];
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | readonly string[]) => {
    const list = Array.isArray(tokens) ? tokens : [tokens];
    mockLookups.push([...list]);
    return Array.isArray(tokens) ? list : list[0];
  },
}));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (color: string, alpha: number) => `${color}@${alpha}`,
}));

function readChrome() {
  mockLookups = [];
  let chrome: ViewStyle | undefined;
  function Probe() {
    chrome = useControlChrome();
    return null;
  }
  act(() => {
    TestRenderer.create(<Probe />);
  });
  return chrome!;
}

describe('useControlChrome', () => {
  it('draws the glass pairing: a faint fill with a hairline edge', () => {
    expect(readChrome()).toEqual({
      backgroundColor: 'surface-secondary',
      borderColor: 'muted@0.3',
      borderWidth: 1,
    });
  });

  it('asks the theme once, not once per colour group', () => {
    readChrome();
    expect(mockLookups).toHaveLength(1);
  });
});
