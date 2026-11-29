/** @jest-environment node */
import TestRenderer, { act } from 'react-test-renderer';

import { E2EAccessibilityProbe, E2E_PROBES_ENABLED } from '@/shared/lib/e2e/E2EAccessibilityProbe';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// iOS E2E drives a dev client (__DEV__); Android's bundled E2E build is
// forced to EXPO_PUBLIC_E2E_LOGS=1. Either way SHOW_LOGS is on.
jest.mock('@/shared/lib/loggerCore', () => ({
  ...jest.requireActual('@/shared/lib/loggerCore'),
  SHOW_LOGS: true,
}));

it('mounts e2e probes in dev clients and bundled e2e builds', () => {
  expect(E2E_PROBES_ENABLED).toBe(true);
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      <E2EAccessibilityProbe testID="wallet-probe" accessibilityLabel="probe" />
    );
  });
  expect(renderer.toJSON()).not.toBeNull();
});
