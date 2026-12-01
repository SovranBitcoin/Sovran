/** @jest-environment node */
import TestRenderer, { act } from 'react-test-renderer';

import { PaymentIdentity } from '@/shared/ui/composed/Nip05Identity';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PUBKEY = 'ab'.repeat(32);
const mockNpubEncode = jest.fn((hex: string) => `npub-of-${hex.slice(0, 4)}`);
jest.mock('nostr-tools/nip19', () => ({ npubEncode: (hex: string) => mockNpubEncode(hex) }));
// eslint-disable-next-line no-restricted-syntax -- parseable theme fixture color
jest.mock('@/shared/hooks/useThemeColor', () => ({ useThemeColor: () => '#888888' }));
jest.mock('@/shared/hooks/useNip05Verification', () => ({ useNip05Verification: jest.fn() }));
jest.mock('assets/icons', () => ({ __esModule: true, default: 'Icon' }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: 'Text' }));
jest.mock('react-native-web/dist/exports/View', () => ({ __esModule: true, default: 'RNView' }));

function render(props: React.ComponentProps<typeof PaymentIdentity>) {
  mockNpubEncode.mockClear();
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<PaymentIdentity {...props} />);
  });
  return renderer;
}

describe('the payment identity', () => {
  it('shows the key, and names it in the accessibility label', () => {
    const key = render({ pubkey: PUBKEY }).root.findByProps({ testID: 'payment-identity-key' });
    expect(key.props.children).toBe('npub-of-abab');
    expect(key.props.accessibilityLabel).toBe('Public key npub-of-abab');
  });

  it('draws nothing for a malformed key', () => {
    expect(render({ pubkey: 'xyz' }).toJSON()).toBeNull();
  });

  it('encodes the key once per render', () => {
    render({ pubkey: PUBKEY });
    expect(mockNpubEncode).toHaveBeenCalledTimes(1);
  });
});
