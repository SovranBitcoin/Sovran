/** @jest-environment node */
import TestRenderer, { act } from 'react-test-renderer';

import { ReceivePaymentRequestTab } from '@/features/receive/components/ReceivePaymentRequestTab';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

jest.mock('@/shared/hooks/useGuardedRouter', () => ({ guardedRouter: { navigate: jest.fn() } }));
jest.mock('wallet', () => ({ accountMintUrls: () => ['https://mint.example'] }));
jest.mock('@/shared/lib/logger', () => ({ paymentLog: { info: jest.fn() } }));
jest.mock('@/shared/lib/qr', () => ({ expectedQrPayloadLength: () => 100 }));
jest.mock('@/shared/blocks/PaymentInfo', () => ({ PaymentInfo: 'payment-info' }));
jest.mock('@/features/receive/components/CreqCustomizationCard', () => ({
  CreqCustomizationCard: 'customization',
}));
jest.mock('@/features/receive/components/ReceiveRailPlaceholder', () => ({
  ReceiveRailPlaceholder: 'placeholder',
}));
jest.mock('@/shared/ui/composed/ActionSegmentsCard', () => ({ ActionSegmentsCard: 'segments' }));
jest.mock('@/shared/ui/primitives/Button', () => ({ Button: 'button' }));
jest.mock('@/shared/ui/primitives/Text', () => ({ Text: 'text' }));
jest.mock('@/shared/ui/primitives/View/View', () => ({ View: 'view' }));
jest.mock('@/shared/stores/profile/mintStore', () => ({
  useMintStore: (select: (state: Record<string, unknown>) => unknown) =>
    select({ creqP2pkLock: false, setCreqP2pkLock: jest.fn(), setCreqMintExcluded: jest.fn() }),
}));
jest.mock('@/assets/icons', () => ({ __esModule: true, default: 'icon' }));

type TabProps = React.ComponentProps<typeof ReceivePaymentRequestTab>;
const WALLET: TabProps['walletContext'] = {
  trustedMintUrls: ['https://mint.example'],
  mintMethodCapabilities: {},
};
const NO_SELECTION: TabProps['mintSelection'] = {
  options: [],
  displayMints: [],
  hasP2pkCapableMint: false,
  p2pkLockEffective: false,
  needsExclusionReset: false,
  advertisedCount: 0,
  totalCount: 0,
};

function render(creq: Record<string, unknown>) {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      <ReceivePaymentRequestTab
        unit="sat"
        walletContext={WALLET}
        muted="grey"
        creq={creq as never}
        mintSelection={NO_SELECTION}
      />
    );
  });
  return renderer;
}

describe('the Cashu receive tab when its request could not be made', () => {
  const failure = { message: 'Nostr transport unavailable: no profile key', authored: true };

  it('says why, and offers to try again', () => {
    const rotate = jest.fn(async () => undefined);
    const renderer = render({ request: null, error: failure, isLoading: false, rotate });
    expect(JSON.stringify(renderer.toJSON())).toContain(
      'Could not load the payment request. Nostr transport unavailable: no profile key'
    );
    const retry = renderer.root.findByProps({ testID: 'receive-creq-retry' });
    expect(retry.props.text).toBe('Try again');
    act(() => void retry.props.onPress());
    expect(rotate).toHaveBeenCalledTimes(1);
  });

  it('shows the request, not the failure, once one exists', () => {
    const request = { encodedRequest: 'creqA…' };
    const renderer = render({ request, error: failure, isLoading: false, rotate: jest.fn() });
    expect(renderer.root.findAllByProps({ testID: 'receive-creq-retry' })).toHaveLength(0);
    expect(renderer.root.findAllByType('payment-info' as never)).toHaveLength(1);
  });
});
