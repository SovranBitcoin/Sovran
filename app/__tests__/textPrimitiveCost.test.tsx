/** @jest-environment node */
import TestRenderer, { act } from 'react-test-renderer';

import { withAlpha } from '@/shared/lib/color';
import { Text, UntranslatedText } from '@/shared/ui/primitives/Text';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
const FOREGROUND = '#eeeeee';
const mockUseThemeColor = jest.fn((_token: string) => FOREGROUND);
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (token: string) => mockUseThemeColor(token),
}));
const mockFirePressHaptic = jest.fn();
jest.mock('@/shared/ui/primitives/Haptics', () => ({
  firePressHaptic: () => mockFirePressHaptic(),
}));
// The Jest preset compiles `react-native` to react-native-web, whose components
// rewrite `style`. String hosts show the props the primitive passes down.
jest.mock('react-native-web/dist/exports/Text', () => ({ __esModule: true, default: 'RNText' }));
jest.mock('react-native-web/dist/exports/View', () => ({ __esModule: true, default: 'RNView' }));

type Json = TestRenderer.ReactTestRendererJSON;

function create(element: React.ReactElement) {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  return renderer;
}
const render = (element: React.ReactElement) => create(element).toJSON() as Json;

beforeEach(() => {
  mockUseThemeColor.mockClear();
  mockFirePressHaptic.mockClear();
});

describe('text content', () => {
  it('draws the theme colour, the family for its weight, then the caller’s style and colour', () => {
    const tree = render(
      <Text bold size={16} color="red" style={{ margin: 1 }} testID="label">
        hi
      </Text>
    );
    expect(tree.type).toBe('RNText');
    expect(tree.props.style).toEqual([
      { color: FOREGROUND, fontFamily: 'OxygenBold', fontSize: 16 },
      { margin: 1 },
      { color: 'red' },
    ]);
    expect(tree.props.testID).toBe('label');
    expect(tree.children).toEqual(['hi']);
  });

  it.each([
    [<Text key="a">x</Text>, 'OxygenRegular'],
    [<Text key="b" overpass semibold />, 'OverpassSemibold'],
    [<Text key="c" family="mona" weight="extrabold" />, 'MonaSans-ExtraBold'],
    [<UntranslatedText key="d" family="overpass" heavy />, 'OverpassHeavy'],
  ])('resolves the font family', (element, family) => {
    expect(render(element).props.style[0]).toEqual({
      color: FOREGROUND,
      fontFamily: family,
      fontSize: 14,
    });
  });

  it('slants italic text', () => {
    expect(render(<Text italic />).props.style[0]).toMatchObject({ fontStyle: 'italic' });
  });

  it('shows the fallback only when there is no content', () => {
    expect(render(<Text fallback="—" />).children).toEqual(['—']);
    expect(render(<Text fallback="—">7</Text>).children).toEqual(['7']);
    expect(render(<Text />).children).toBeNull();
  });

  it('gives a tappable text the press haptic, and no other', () => {
    const onPressIn = jest.fn();
    const tappable = render(<Text onPress={() => {}} onPressIn={onPressIn} />);
    tappable.props.onPressIn({});
    expect(mockFirePressHaptic).toHaveBeenCalledTimes(1);
    expect(onPressIn).toHaveBeenCalledTimes(1);

    render(<Text onPress={() => {}} disabled onPressIn={onPressIn} />).props.onPressIn({});
    expect(render(<Text />).props.onPressIn).toBeUndefined();
    expect(mockFirePressHaptic).toHaveBeenCalledTimes(1);
  });
});

describe('the cost of a text', () => {
  it('is one component over the host text and reads the theme once', () => {
    const renderer = create(<Text>hi</Text>);
    expect(renderer.root.findAll(() => true)).toHaveLength(2);
    expect(mockUseThemeColor).toHaveBeenCalledTimes(1);
  });
});

describe('loading text', () => {
  it('draws a faint bar over hidden text the size of the placeholder', () => {
    const tree = render(<Text loading placeholder="Username" size={18} />);
    expect(tree.type).toBe('RNView');
    expect(tree.props.style).toEqual({ overflow: 'hidden', alignSelf: 'flex-start' });
    const [bar, hidden] = tree.children as Json[];
    expect(bar.props.style[1]).toEqual({
      borderRadius: 4,
      backgroundColor: withAlpha(FOREGROUND, 0.07),
    });
    expect(hidden.children).toEqual(['Username']);
    expect(hidden.props.style[0]).toMatchObject({ fontSize: 18 });
    expect(hidden.props.style[1]).toEqual([undefined, { opacity: 0 }]);
  });

  it('sizes from the content, then the fallback, then a space', () => {
    const hiddenText = (element: React.ReactElement) =>
      ((render(element).children as Json[])[1].children as string[])[0];
    expect(hiddenText(<Text loading>content</Text>)).toBe('content');
    expect(hiddenText(<Text loading fallback="fallback" />)).toBe('fallback');
    expect(hiddenText(<Text loading />)).toBe(' ');
  });

  it('follows the text’s alignment', () => {
    expect(render(<Text loading style={{ textAlign: 'center' }} />).props.style).toEqual([
      { overflow: 'hidden', alignSelf: 'flex-start' },
      { alignSelf: 'center' },
    ]);
  });
});
