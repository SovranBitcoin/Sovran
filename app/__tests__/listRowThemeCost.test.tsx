import TestRenderer, { act } from 'react-test-renderer';

import { ListRow } from '@/shared/ui/composed/ListRow';

// eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
const FOREGROUND = '#eeeeee';
const requested: string[] = [];
jest.mock('@/shared/hooks/useThemeColor', () => ({
  useThemeColor: (tokens: string | readonly string[]) => {
    const list = Array.isArray(tokens) ? tokens : [tokens];
    requested.push(...list);
    return Array.isArray(tokens) ? list.map(() => FOREGROUND) : FOREGROUND;
  },
}));
jest.mock('assets/icons', () => ({ __esModule: true, default: 'Icon' }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: 'Text' }));
jest.mock('@/shared/ui/primitives/Avatar', () => ({ Avatar: 'Avatar' }));

function render() {
  requested.length = 0;
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<ListRow title="Mint" icon={{ name: 'x' }} />);
  });
  return renderer;
}

describe('a list row', () => {
  it('draws its title and icon in the foreground', () => {
    const root = render().root;
    expect(root.findByType('Text' as never).props.color).toBe(FOREGROUND);
    expect(root.findByType('Icon' as never).props.color).toBe(FOREGROUND);
  });

  it('reads the foreground once, through the style paint', () => {
    render();
    expect(requested.filter((token) => token === 'foreground')).toHaveLength(1);
  });
});
