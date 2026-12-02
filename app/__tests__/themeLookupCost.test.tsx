/** @jest-environment node */
import TestRenderer, { act } from 'react-test-renderer';

import { PresenceDot } from '@/shared/ui/primitives/PresenceDot';
import { Badge } from '@/shared/ui/primitives/Badge';
import { SelectableCheckSquare } from '@/shared/ui/primitives/SelectableCheck/SelectableCheck.square';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The theme answers with the token's own name, so a colour shows which token drew it.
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
jest.mock('expo-blur', () => ({ BlurView: 'BlurView' }));
jest.mock('react-native-web/dist/exports/View', () => ({ __esModule: true, default: 'RNView' }));
jest.mock('react-native-web/dist/exports/Text', () => ({ __esModule: true, default: 'RNText' }));
jest.mock('assets/icons', () => ({ __esModule: true, default: 'Icon' }));
jest.mock('@/shared/ui/primitives/Haptics', () => ({ SELECTION_HAPTICS: {} }));
jest.mock('@/shared/ui/primitives/Pressable', () => ({ Pressable: 'Pressable' }));

function render(element: React.ReactElement) {
  mockRequested = [];
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  return renderer;
}
const flat = (style: unknown): Record<string, unknown> =>
  Object.assign({}, ...(Array.isArray(style) ? style.flat(Infinity) : [style]).filter(Boolean));

describe('Badge', () => {
  it.each([
    ['primary', 'default-foreground', 'foreground'],
    ['secondary', 'default-foreground', 'surface-secondary'],
    ['warning', 'danger', 'red-500'],
    ['error', 'danger', 'red-500'],
    ['success', 'green-500', 'success'],
    ['star', 'yellow-300', 'yellow-300'],
    [undefined, 'default-foreground', 'surface'],
  ] as const)('%s draws a %s fill and %s content', (variant, fill, content) => {
    const renderer = render(
      <Badge variant={variant} icon="x">
        label
      </Badge>
    );
    expect(renderer.root.findByType('Icon' as never).props.color).toBe(content);
    const host = renderer.root.findAll((node) => node.props.colorBlur !== undefined)[0]!;
    expect(host.props.colorBlur).toBe(`${content}@0.2`);
    expect(flat(host.props.style).backgroundColor).toBe(`${fill}@0.2`);
    expect(mockRequested.length).toBeLessThanOrEqual(3); // fill, content, and the label's own
  });
});

describe('SelectableCheckSquare', () => {
  it.each([
    ['default', 'foreground', 'surface'],
    ['primary', 'blue-300', 'white'],
    ['success', 'green-400', 'white'],
    ['warning', 'warning', 'white'],
    ['error', 'danger', 'white'],
  ] as const)('%s fills with %s and marks with %s', (variant, fill, mark) => {
    const renderer = render(<SelectableCheckSquare selected variant={variant} />);
    const box = renderer.root.findAll((node) => flat(node.props.style).borderWidth === 1.5)[0]!;
    expect(flat(box.props.style).backgroundColor).toBe(fill);
    expect(flat(box.props.style).borderColor).toBe(variant === 'default' ? 'muted' : fill);
    expect(renderer.root.findByType('Icon' as never).props.color).toBe(mark);
    expect(mockRequested.length).toBeLessThanOrEqual(3);
  });

  it('draws the muted border and no fill when unselected', () => {
    const renderer = render(<SelectableCheckSquare selected={false} variant="success" />);
    const box = renderer.root.findAll((node) => flat(node.props.style).borderWidth === 1.5)[0]!;
    expect(flat(box.props.style)).toMatchObject({
      borderColor: 'muted',
      backgroundColor: 'transparent',
    });
  });
});

describe('PresenceDot', () => {
  it.each([
    ['online', 'success'],
    ['degraded', 'warning'],
    ['offline', 'danger'],
  ] as const)('draws a %s dot in %s with the background as its ring', (presence, color) => {
    const renderer = render(<PresenceDot presence={presence} size={40} />);
    const dot = renderer.toJSON() as TestRenderer.ReactTestRendererJSON;
    expect(dot.props.style).toMatchObject({ backgroundColor: color, borderColor: 'background' });
    expect(mockRequested.length).toBeLessThanOrEqual(2);
  });

  it('draws nothing without a presence', () => {
    expect(render(<PresenceDot size={40} />).toJSON()).toBeNull();
  });
});

describe('a badge given an empty colour', () => {
  it('draws its variant colour, as it does with none', () => {
    const text = (color?: string) =>
      render(
        <Badge variant="secondary" color={color}>
          Pending
        </Badge>
      ).root.findByType('RNText' as never).props.style;
    expect(flat(text(''))).toEqual(flat(text(undefined)));
  });
});
