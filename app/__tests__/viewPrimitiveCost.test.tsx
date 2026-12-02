/** @jest-environment node */
import { useEffect } from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { HStack } from '@/shared/ui/primitives/View/HStack';
import { View } from '@/shared/ui/primitives/View/View';
import { VStack } from '@/shared/ui/primitives/View/VStack';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
const DARK = '#000000';
// eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
const LIGHT = '#ffffff';
const mockUseThemeColor = jest.fn((_token: string) => DARK);
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (token: string) => mockUseThemeColor(token),
}));
jest.mock('expo-blur', () => ({ BlurView: 'BlurView' }));
// The Jest preset compiles `react-native` to react-native-web, whose View rewrites
// `className` and `style`. A string host shows the props the primitive passes down.
jest.mock('react-native-web/dist/exports/View', () => ({ __esModule: true, default: 'RNView' }));
let mockSupportsBlur = true;
jest.mock('@/shared/lib/version', () => ({
  ...jest.requireActual('@/shared/lib/version'),
  supportsBlur: () => mockSupportsBlur,
}));

type Json = TestRenderer.ReactTestRendererJSON;

function render(element: React.ReactElement): Json {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  return renderer.toJSON() as Json;
}

const children = (node: Json) => (node.children ?? []) as Json[];

beforeEach(() => {
  mockUseThemeColor.mockClear();
  mockSupportsBlur = true;
});

describe('a view that draws no blur', () => {
  it('renders one host view carrying the caller’s props', () => {
    const tree = render(
      <View className="bg-surface p-4" style={{ opacity: 0.5 }} testID="plain">
        <View testID="child" />
      </View>
    );
    expect(tree.props).toMatchObject({
      className: 'bg-surface p-4',
      style: { opacity: 0.5 },
      testID: 'plain',
    });
    expect(children(tree).map((child) => child.props.testID)).toEqual(['child']);
  });

  it.each([
    ['View', <View key="v" />],
    ['VStack', <VStack key="v" gap={8} />],
    ['HStack', <HStack key="h" gap={8} />],
    ['View asked to blur where blur is unsupported', <View key="b" blur />],
  ])('%s reads no theme colour', (name, element) => {
    mockSupportsBlur = !name.includes('unsupported');
    render(element);
    expect(mockUseThemeColor).not.toHaveBeenCalled();
  });
});

describe('a stack', () => {
  it.each([
    ['VStack', <VStack key="v" />],
    ['HStack', <HStack key="h" />],
  ])('%s is one component over the host view', (_name, element) => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(element);
    });
    expect(renderer.root.findAll(() => true)).toHaveLength(2);
  });

  it('writes only the flex properties the caller set', () => {
    expect(render(<VStack className="items-center" />).props.style).toEqual({
      flexDirection: 'column',
    });
    expect(
      render(<VStack gap={8} align="flex-end" justify="center" flex={1} wrap="wrap" />).props.style
    ).toEqual({
      flexDirection: 'column',
      alignItems: 'flex-end',
      justifyContent: 'center',
      flex: 1,
      flexWrap: 'wrap',
      gap: 8,
    });
  });

  it('centres a row unless told otherwise, and lets the caller’s style win', () => {
    expect(render(<HStack />).props.style).toEqual({ flexDirection: 'row', alignItems: 'center' });
    expect(
      render(<HStack align="flex-start" style={{ flexDirection: 'column' }} />).props.style
    ).toEqual({ flexDirection: 'column', alignItems: 'flex-start' });
  });
});

describe('a view that draws blur', () => {
  it('clips, drops its own background and puts the blur under its children', () => {
    const tree = render(
      <View blur className="bg-surface rounded-xl" style={{ backgroundColor: 'red', padding: 4 }}>
        <View testID="child" />
      </View>
    );
    expect(tree.props.className).toBe('rounded-xl');
    expect(tree.props.style).toEqual([{ padding: 4 }, { overflow: 'hidden' }]);
    const [blur, child] = children(tree);
    expect(blur.type).toBe('BlurView');
    expect(blur.props).toMatchObject({ intensity: 70, tint: 'dark' });
    expect(child.props.testID).toBe('child');
  });

  it('tints for a light theme and paints the colour overlay first', () => {
    mockUseThemeColor.mockReturnValue(LIGHT);
    const tree = render(<View blur colorBlur="rgba(0,0,0,0.2)" blurIntensity={40} />);
    const [overlay, blur] = children(tree);
    expect(overlay.props.style).toMatchObject({ backgroundColor: 'rgba(0,0,0,0.2)' });
    expect(blur.props).toMatchObject({ intensity: 40, tint: 'systemThickMaterialLight' });
  });

  it('keeps a caller’s tint, and a stack strips its background too', () => {
    const tree = render(<VStack blur blurTint="prominent" className="bg-surface gap-2" />);
    expect(tree.props.className).toBe('gap-2');
    expect(children(tree)[0].props.tint).toBe('prominent');
  });
});

describe('turning blur on', () => {
  it.each([
    ['View', View],
    ['VStack', VStack],
    ['HStack', HStack],
  ])('keeps a %s’s host view and its keyed children mounted', (_name, Component) => {
    const mounts = jest.fn();
    const refs = jest.fn();
    function Child() {
      useEffect(() => mounts(), []);
      return null;
    }
    const element = (blur: boolean) => (
      <Component blur={blur} ref={refs}>
        <Child key="child" />
      </Component>
    );
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(element(false), { createNodeMock: () => ({}) });
    });
    act(() => renderer.update(element(true)));
    expect(mounts).toHaveBeenCalledTimes(1);
    expect(refs).toHaveBeenCalledTimes(1);
  });
});

describe('a blurred stack', () => {
  it('drops a background class wherever it sits in the class string', () => {
    // Joined here because the class sorter rewrites a literal with a newline in it.
    const classes = ['p-4', 'bg-surface'].join('\n');
    expect(render(<VStack blur className={classes} />).props.className).toBe('p-4');
  });
});

describe('a row', () => {
  it('centres when align is null as well as when it is absent', () => {
    const align = null as unknown as undefined;
    expect(render(<HStack align={align} />).props.style).toEqual({
      flexDirection: 'row',
      alignItems: 'center',
    });
  });
});
