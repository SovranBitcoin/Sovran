import { expect, it, vi } from 'vitest';

import { createTestMachine } from '../_harness/createTestMachine';
import { INPUTS, WALLETS } from '../_harness/fixtures';

it('asks the host to recheck connectivity as every payment action starts, without waiting', async () => {
  let answered = false;
  const recheckOffline = vi.fn(() => {
    // The host answers later; the machine must not wait for it.
    void Promise.resolve().then(() => (answered = true));
  });
  const tm = createTestMachine({ wallet: WALLETS.default, recheckOffline });
  // A scanned fixed-amount payment request goes straight to its preview.
  await tm.machine.execute(INPUTS.paymentRequestBasic, { reset: true });
  expect(recheckOffline).toHaveBeenCalledTimes(1);
  const before = recheckOffline.mock.calls.length;
  await tm.machine.send({ type: 'START_RECEIVE' });
  expect(recheckOffline.mock.calls.length).toBe(before + 1);
  expect(answered).toBe(true);
});
