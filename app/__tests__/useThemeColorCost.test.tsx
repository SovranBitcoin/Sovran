/** @jest-environment node */
import TestRenderer, { act } from 'react-test-renderer';

import { useThemeColor } from '@/shared/hooks/useThemeColor';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockVariables: Record<string, string | number | undefined> = {};
const mockUseCSSVariable = jest.fn((names: string[]) => names.map((name) => mockVariables[name]));
jest.mock('uniwind', () => ({
  useCSSVariable: (names: string[]) => mockUseCSSVariable(names),
}));
jest.mock('@/shared/lib/logger', () => ({ themeLog: { error: jest.fn() } }));

/** Renders a component that reads `tokens`, `renders` times, and returns the last result. */
function read(tokens: string | readonly string[], renders = 1): string | string[] {
  let result!: string | string[];
  function Probe() {
    // The fixture reads tokens by plain name, including one the theme does not declare.
    result = useThemeColor(tokens as never);
    return null;
  }
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<Probe />);
  });
  for (let i = 1; i < renders; i += 1) act(() => renderer.update(<Probe />));
  return result;
}

beforeEach(() => {
  mockUseCSSVariable.mockClear();
  mockVariables = { '--color-foreground': 'white', '--color-danger': 'red', '--color-muted': 7 };
});

describe('what a theme lookup returns', () => {
  it('resolves one token to a string and several to a list in order', () => {
    expect(read('danger')).toBe('red');
    expect(read(['danger', 'foreground'])).toEqual(['red', 'white']);
  });

  it('turns a numeric value into a string', () => {
    expect(read('muted')).toBe('7');
  });

  it('falls back to the foreground, then to grey, for a token that does not resolve', () => {
    expect(read(['accent', 'danger'])).toEqual(['white', 'red']);
    mockVariables = {};
    // eslint-disable-next-line no-restricted-syntax -- the hook's last-resort grey
    expect(read('accent')).toBe('#8E8E93');
  });
});

describe('the cost of a theme lookup', () => {
  it.each([
    ['one token', 'danger' as const],
    ['several tokens', ['danger', 'foreground'] as const],
  ])('hands Uniwind the same variable list on every render for %s', (_name, tokens) => {
    read(tokens, 3);
    const lists = mockUseCSSVariable.mock.calls.map(([names]) => names);
    expect(lists).toHaveLength(3);
    expect(lists[1]).toBe(lists[0]);
    expect(lists[2]).toBe(lists[0]);
  });
});
