/** @jest-environment node */
import TestRenderer, { act } from 'react-test-renderer';

import { CircleActionButtonShell } from '@/shared/ui/composed/CircleActionButton/CircleActionButtonShell';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockRequested: string[] = [];
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | readonly string[]) => {
    const list = Array.isArray(tokens) ? tokens : [tokens];
    mockRequested.push(...list);
    return Array.isArray(tokens) ? list : list[0];
  },
}));
jest.mock('@/shared/lib/color', () => ({
  ...jest.requireActual('@/shared/lib/color'),
  withAlpha: (color: string, alpha: number) => `${color}@${alpha}`,
}));
jest.mock('react-native-web/dist/exports/View', () => ({ __esModule: true, default: 'RNView' }));
jest.mock('react-native-web/dist/exports/Text', () => ({ __esModule: true, default: 'RNText' }));

function render(label?: string) {
  mockRequested = [];
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      <CircleActionButtonShell icon="x" label={label}>
        {null}
      </CircleActionButtonShell>
    );
  });
  return renderer;
}
const flat = (style: unknown): Record<string, unknown> =>
  Object.assign({}, ...(Array.isArray(style) ? style.flat(Infinity) : [style]).filter(Boolean));

describe('CircleActionButtonShell', () => {
  it('draws a caption in the foreground at 70%', () => {
    const renderer = render('Send');
    const caption = renderer.root.findAll((node) => flat(node.props.style).marginTop === 6)[0]!;
    expect(flat(caption.props.style).color).toBe('foreground@0.7');
    expect(renderer.root.findAll((node) => node.props.children === 'Send').length).toBeGreaterThan(
      0
    );
  });

  it('asks the theme for nothing when there is no caption', () => {
    render();
    expect(mockRequested).toEqual([]);
  });
});
