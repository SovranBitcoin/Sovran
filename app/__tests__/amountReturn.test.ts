import { mintPickerUnderlay } from '@/features/send/lib/amountReturn';

const flow = (group: string, names: string[], index = names.length - 1) => ({
  name: group,
  state: { index, routes: names.map((name) => ({ name })) },
});
const root = (...routes: { name: string; state?: unknown }[]) =>
  ({ index: routes.length - 1, routes }) as Parameters<typeof mintPickerUnderlay>[0];

describe('mintPickerUnderlay', () => {
  it('is the amount screen only when that is directly beneath the current picker', () => {
    expect(
      mintPickerUnderlay(
        root({ name: '(drawer)' }, flow('(send-flow)', ['send', 'amount', 'mintSelect'])),
        '(send-flow)'
      )
    ).toBe('amount');
    expect(
      mintPickerUnderlay(
        root(flow('(send-flow)', ['amount', 'mintInfo', 'mintSelect'])),
        '(send-flow)'
      )
    ).toBe('other');
  });

  it('is nothing for a first screen, or a picker that is not on top', () => {
    expect(
      mintPickerUnderlay(
        root({ name: '(drawer)' }, flow('(receive-flow)', ['mintSelect'])),
        '(receive-flow)'
      )
    ).toBeNull();
    expect(mintPickerUnderlay(root(flow('(send-flow)', ['amount'])), '(send-flow)')).toBeNull();
    // Below the focused route: the picker is in the stack, and not the current screen.
    expect(
      mintPickerUnderlay(
        root(flow('(send-flow)', ['amount', 'mintSelect', 'camera'])),
        '(send-flow)'
      )
    ).toBeNull();
    expect(
      mintPickerUnderlay(root(flow('(send-flow)', ['amount', 'mintSelect'], 0)), '(send-flow)')
    ).toBeNull();
  });

  it('does not read another flow, and survives a navigator that is not ready', () => {
    expect(
      mintPickerUnderlay(root(flow('(send-flow)', ['amount', 'mintSelect'])), '(receive-flow)')
    ).toBeNull();
    expect(mintPickerUnderlay(undefined, '(send-flow)')).toBeNull();
  });
});
