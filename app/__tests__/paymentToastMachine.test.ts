/**
 * @jest-environment node
 *
 * The payment toast state machine, on fake timers: what is on screen at every
 * moment for one payment, for overlapping payments, and for a payment in steps.
 */

import {
  createPaymentToastMachine,
  TOAST_TIMING,
  type ToastView,
} from '@/shared/lib/popup/paymentToastMachine';

const { spinnerDelayMs, minVisibleMs, resultMs, closeAfterMs, workingMaxMs } = TOAST_TIMING;

function setup() {
  const changes: ToastView<string>[][] = [];
  const finished: string[] = [];
  const machine = createPaymentToastMachine<string>({
    onChange: (views) => changes.push(views),
    onFinished: ({ key, phase }) => finished.push(`${key}:${phase}`),
  });
  /** What is on screen now, as `key:phase:content`. */
  const screen = () => machine.views().map((v) => `${v.key}:${v.phase}:${v.content}`);
  /** Every state the toast `key` has ever drawn, in order, without repeats. */
  const drawn = (key: string) => {
    const seen: string[] = ['hidden'];
    for (const views of changes) {
      const view = views.find((v) => v.key === key);
      const label = view ? `${view.phase}:${view.content}` : 'hidden';
      if (seen[seen.length - 1] !== label) seen.push(label);
    }
    return seen;
  };
  return { machine, screen, drawn, changes, finished };
}

const advance = (ms: number) => jest.advanceTimersByTime(ms);

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('one payment', () => {
  it('shows no spinner when the result arrives within the spinner delay', () => {
    const { machine, screen, drawn } = setup();
    machine.start('melt:q1', 'pay');
    expect(screen()).toEqual([]);
    advance(spinnerDelayMs - 1);
    expect(screen()).toEqual([]);
    machine.report('melt:q1', 'done', 'paid');
    expect(screen()).toEqual(['melt:q1:done:paid']);
    advance(resultMs + 1000);
    expect(drawn('melt:q1')).toEqual(['hidden', 'done:paid', 'hidden']);
  });

  it('spins once the delay passes, and holds each state a minimum time', () => {
    const { machine, screen } = setup();
    machine.start('melt:q1', 'pay');
    advance(spinnerDelayMs);
    expect(screen()).toEqual(['melt:q1:working:pay']);
    // The result lands 100 ms after the spinner appeared: the spinner stays
    // its minimum, then the result replaces it.
    advance(100);
    machine.report('melt:q1', 'done', 'paid');
    expect(screen()).toEqual(['melt:q1:working:pay']);
    advance(minVisibleMs - 100 - 1);
    expect(screen()).toEqual(['melt:q1:working:pay']);
    advance(1);
    expect(screen()).toEqual(['melt:q1:done:paid']);
  });

  it('keeps a result on screen for exactly its time, then never replays it', () => {
    const { machine, screen, finished } = setup();
    machine.report('melt:q1', 'done', 'paid');
    advance(resultMs - 1);
    expect(screen()).toEqual(['melt:q1:done:paid']);
    advance(1);
    expect(screen()).toEqual([]);
    expect(finished).toEqual(['melt:q1:done']);
    // The same result delivered again (a replayed wallet event) is not shown.
    machine.report('melt:q1', 'done', 'paid');
    machine.start('melt:q1', 'pay');
    advance(spinnerDelayMs);
    expect(screen()).toEqual([]);
  });

  it('does not restart a result timer when more is learned about the same result', () => {
    const { machine, screen } = setup();
    machine.report('melt:q1', 'done', 'paid');
    advance(resultMs - 500);
    machine.report('melt:q1', 'done', 'paid, with id');
    expect(screen()).toEqual(['melt:q1:done:paid, with id']);
    advance(500);
    expect(screen()).toEqual([]);
  });

  it('stops spinning once handed off, says so, and closes itself', () => {
    const { machine, screen, finished } = setup();
    machine.start('send:op1', 'request');
    advance(spinnerDelayMs + minVisibleMs);
    machine.report('send:op1', 'handed-off', 'waiting for recipient');
    expect(screen()).toEqual(['send:op1:handed-off:waiting for recipient']);
    advance(closeAfterMs);
    expect(screen()).toEqual([]);
    // Hours later the recipient claims: the result is still told, once.
    advance(5 * 60 * 60 * 1000);
    expect(finished).toEqual([]);
    machine.report('send:op1', 'done', 'claimed');
    expect(screen()).toEqual(['send:op1:done:claimed']);
    advance(resultMs);
    expect(finished).toEqual(['send:op1:done']);
  });

  it('never spins longer than the working maximum: it turns slow and closes', () => {
    const { machine, screen } = setup();
    machine.start('melt:q1', 'pay');
    advance(spinnerDelayMs + workingMaxMs - 1);
    expect(screen()).toEqual(['melt:q1:working:pay']);
    advance(1);
    expect(screen()).toEqual(['melt:q1:slow:pay']);
    advance(closeAfterMs);
    expect(screen()).toEqual([]);
    machine.report('melt:q1', 'done', 'paid');
    expect(screen()).toEqual(['melt:q1:done:paid']);
  });

  it('turns slow at the moment its caller named, when that is sooner', () => {
    const { machine, screen } = setup();
    machine.start('melt:q1', 'pay', { slowAt: Date.now() + 5000 });
    advance(4999);
    expect(screen()).toEqual(['melt:q1:working:pay']);
    advance(1);
    expect(screen()).toEqual(['melt:q1:slow:pay']);
  });

  it('takes a later, sooner slow moment for a spinner already on screen', () => {
    const { machine, screen } = setup();
    machine.start('melt:q1', 'pay');
    advance(spinnerDelayMs);
    machine.report('melt:q1', 'working', 'pay', { slowAt: Date.now() + 2000 });
    advance(1999);
    expect(screen()).toEqual(['melt:q1:working:pay']);
    advance(1);
    expect(screen()).toEqual(['melt:q1:slow:pay']);
  });

  it('answers what is known about a payment whether or not its toast is on screen', () => {
    const { machine } = setup();
    expect(machine.get('melt:q1')).toBeUndefined();
    machine.start('melt:q1', 'pay');
    expect(machine.views()).toEqual([]);
    expect(machine.get('melt:q1')).toEqual({ key: 'melt:q1', phase: 'working', content: 'pay' });
    expect(machine.tracked()).toEqual([{ key: 'melt:q1', phase: 'working', content: 'pay' }]);
    machine.report('melt:q1', 'done', 'paid');
    advance(resultMs);
    expect(machine.get('melt:q1')).toBeUndefined();
    expect(machine.tracked()).toEqual([]);
  });

  it('lets a late success correct a failure still on screen', () => {
    const { machine, screen } = setup();
    machine.start('melt:q1', 'pay');
    advance(spinnerDelayMs + minVisibleMs);
    machine.report('melt:q1', 'failed', 'no reply');
    expect(screen()).toEqual(['melt:q1:failed:no reply']);
    advance(minVisibleMs);
    machine.report('melt:q1', 'done', 'paid');
    expect(screen()).toEqual(['melt:q1:done:paid']);
    // The success gets its own full time on screen.
    advance(resultMs - 1);
    expect(screen()).toEqual(['melt:q1:done:paid']);
    advance(1);
    expect(screen()).toEqual([]);
  });

  it('shows a late success after its failure toast has closed, and never the reverse', () => {
    const { machine, screen } = setup();
    machine.report('melt:q1', 'failed', 'no reply');
    advance(resultMs);
    expect(screen()).toEqual([]);
    machine.report('melt:q1', 'done', 'paid');
    expect(screen()).toEqual(['melt:q1:done:paid']);
    // A failure reported after the success changes nothing, now or later.
    machine.report('melt:q1', 'failed', 'stale');
    expect(screen()).toEqual(['melt:q1:done:paid']);
    advance(resultMs);
    machine.report('melt:q1', 'failed', 'stale');
    expect(screen()).toEqual([]);
  });

  it('only moves forward: a finished or handed-off payment does not spin again', () => {
    const { machine, screen } = setup();
    machine.report('send:op1', 'handed-off', 'waiting');
    machine.report('send:op1', 'working', 'sending');
    advance(minVisibleMs);
    expect(screen()).toEqual(['send:op1:handed-off:waiting']);
    machine.report('send:op1', 'done', 'claimed');
    advance(minVisibleMs);
    machine.report('send:op1', 'slow', 'slow');
    machine.report('send:op1', 'handed-off', 'waiting');
    expect(screen()).toEqual(['send:op1:done:claimed']);
  });

  it('starts afresh when a failed payment is tried again', () => {
    const { machine, screen } = setup();
    machine.start('receive:t1', 'redeem');
    advance(spinnerDelayMs + minVisibleMs);
    machine.report('receive:t1', 'failed', 'offline');
    advance(resultMs);
    machine.start('receive:t1', 'redeem');
    advance(spinnerDelayMs);
    expect(screen()).toEqual(['receive:t1:working:redeem']);
  });

  it('is started once, however often its start is reported', () => {
    const { machine, screen, changes } = setup();
    machine.start('mint:q1', 'receiving');
    advance(spinnerDelayMs);
    machine.start('mint:q1', 'receiving');
    machine.start('mint:q1', 'receiving');
    expect(screen()).toEqual(['mint:q1:working:receiving']);
    expect(changes).toHaveLength(1);
  });
});

describe('cancel, clear and the person', () => {
  it('dismisses a cancelled payment at once, before or after its spinner shows', () => {
    const { machine, screen, finished } = setup();
    machine.start('pending:a', 'pay');
    machine.dismiss('pending:a');
    advance(spinnerDelayMs * 2);
    expect(screen()).toEqual([]);

    machine.start('pending:b', 'pay');
    advance(spinnerDelayMs);
    expect(screen()).toEqual(['pending:b:working:pay']);
    machine.report('pending:b', 'cancelled', 'pay');
    expect(screen()).toEqual([]);
    advance(workingMaxMs * 2);
    expect(screen()).toEqual([]);
    expect(finished).toEqual([]);
  });

  it('dismisses every toast and forgets everything on a profile switch', () => {
    const { machine, screen } = setup();
    machine.report('mint:q2', 'done', 'received');
    advance(resultMs);
    machine.start('melt:q1', 'pay');
    machine.report('mint:q3', 'done', 'received');
    advance(spinnerDelayMs);
    expect(screen()).toHaveLength(2);
    machine.dismissAll();
    expect(screen()).toEqual([]);
    advance(workingMaxMs * 2);
    expect(screen()).toEqual([]);
    // Nothing of the old profile is remembered: the same key can show again.
    machine.report('mint:q2', 'done', 'received');
    expect(screen()).toEqual(['mint:q2:done:received']);
  });

  describe('toasts belong to an account', () => {
    function owned() {
      let account: string | null = 'account-a';
      const changes: ToastView<string>[][] = [];
      const finished: string[] = [];
      const machine = createPaymentToastMachine<string>({
        owner: () => account,
        onChange: (views) => changes.push(views),
        onFinished: ({ key }) => finished.push(key),
      });
      const screen = () => machine.views().map((v) => `${v.key}:${v.phase}:${v.content}`);
      return { machine, screen, finished, switchTo: (next: string | null) => (account = next) };
    }

    it('never completes a parked toast of the account that was left', () => {
      const { machine, screen, switchTo } = owned();
      machine.start('receive:op1', 'A redeems');
      machine.report('receive:op1', 'slow', 'A waits');
      advance(closeAfterMs + 1);
      expect(screen()).toEqual([]);
      expect(machine.get('receive:op1')?.phase).toBe('slow');

      switchTo('account-b');
      // B's own event, under the very same key: A's toast is gone, not finished by it.
      expect(machine.get('receive:op1')).toBeUndefined();
      machine.report('receive:op1', 'done', 'B received');
      expect(screen()).toEqual(['receive:op1:done:B received']);
      expect(machine.tracked()).toHaveLength(1);
    });

    it('takes the left account’s toasts off the screen and stops their timers', () => {
      const { machine, screen, finished, switchTo } = owned();
      machine.report('mint:q1', 'done', 'A received');
      machine.start('melt:q2', 'A pays');
      advance(spinnerDelayMs);
      expect(screen()).toHaveLength(2);

      switchTo('account-b');
      // No call from B is needed: the next tick of A's own timers finds the switch.
      advance(resultMs);
      expect(screen()).toEqual([]);
      expect(machine.tracked()).toEqual([]);
      expect(finished).toEqual([]);
    });

    it('forgets what the left account was shown, and what was held or bound for it', () => {
      const { machine, screen, switchTo } = owned();
      machine.report('send:op1', 'done', 'A sent');
      advance(resultMs + 1);
      machine.start('pending:x', 'A request', { unbound: { group: 'send' } });
      machine.report('send:op2', 'done', 'A sent', { holdForGroup: 'send' });
      machine.start('redeem:t1', 'A redeem');
      machine.bind('redeem:t1', 'receive:opA');

      switchTo('account-b');
      // Not suppressed as already shown, and A's held result never appears.
      machine.report('send:op1', 'done', 'B sent');
      expect(screen()).toEqual(['send:op1:done:B sent']);
      // A's starter key no longer reaches anything.
      machine.report('redeem:t1', 'failed', 'B failed');
      expect(machine.get('receive:opA')).toBeUndefined();
      expect(machine.get('redeem:t1')?.key).toBe('redeem:t1');
      advance(workingMaxMs);
      expect(machine.tracked().map((t) => t.content)).not.toContain('A sent');
    });

    it('ignores a swipe on a toast of the account that was left', () => {
      const { machine, switchTo, finished } = owned();
      machine.report('mint:q1', 'done', 'A received');
      const id = machine.views()[0]!.id;
      switchTo('account-b');
      machine.userDismissed(id);
      expect(finished).toEqual([]);
      expect(machine.tracked()).toEqual([]);
    });
  });

  it('still tells the result of a toast the person swiped away mid-flight, and only the result', () => {
    const { machine, screen } = setup();
    machine.start('melt:q1', 'pay');
    advance(spinnerDelayMs);
    machine.userDismissed(machine.views()[0]!.id);
    expect(screen()).toEqual([]);
    machine.report('melt:q1', 'handed-off', 'waiting');
    expect(screen()).toEqual([]);
    advance(workingMaxMs);
    expect(screen()).toEqual([]);
    machine.report('melt:q1', 'done', 'paid');
    expect(screen()).toEqual(['melt:q1:done:paid']);
  });

  it('is finished with once the person swipes a result away', () => {
    const { machine, screen, finished } = setup();
    machine.report('melt:q1', 'done', 'paid');
    machine.userDismissed(machine.views()[0]!.id);
    expect(screen()).toEqual([]);
    expect(finished).toEqual(['melt:q1:done']);
    machine.report('melt:q1', 'done', 'paid');
    expect(screen()).toEqual([]);
  });
});

describe('overlapping payments', () => {
  it('gives two payments two toasts that never touch each other', () => {
    const { machine, screen } = setup();
    machine.start('melt:send', 'pay');
    advance(spinnerDelayMs);
    machine.start('mint:receive', 'receiving');
    advance(spinnerDelayMs);
    expect(screen()).toEqual(['melt:send:working:pay', 'mint:receive:working:receiving']);

    advance(minVisibleMs);
    machine.report('mint:receive', 'done', 'received');
    expect(screen()).toEqual(['melt:send:working:pay', 'mint:receive:done:received']);
    advance(resultMs);
    // The receive is gone; the send still spins, and still gets its own result.
    expect(screen()).toEqual(['melt:send:working:pay']);
    machine.report('melt:send', 'done', 'paid');
    expect(screen()).toEqual(['melt:send:done:paid']);
    advance(resultMs);
    expect(screen()).toEqual([]);
  });

  it('does not let another toast appearing or leaving move a result timer', () => {
    const { machine, screen } = setup();
    machine.report('melt:a', 'done', 'paid');
    advance(1000);
    machine.report('mint:b', 'done', 'received');
    advance(1000);
    machine.start('melt:c', 'pay');
    machine.dismiss('melt:c');
    advance(999);
    expect(screen()).toEqual(['melt:a:done:paid', 'mint:b:done:received']);
    advance(1);
    expect(screen()).toEqual(['mint:b:done:received']);
    advance(1000);
    expect(screen()).toEqual([]);
  });

  it('keeps the toast and its id when the starter key is bound to the payment', () => {
    const { machine, screen } = setup();
    machine.start('pending:x', 'request', { unbound: { group: 'send' } });
    advance(spinnerDelayMs);
    const id = machine.views()[0]!.id;
    machine.bind('pending:x', 'send:op1');
    expect(machine.views()[0]).toMatchObject({ id, key: 'send:op1', phase: 'working' });
    advance(minVisibleMs);
    machine.report('send:op1', 'done', 'claimed');
    expect(screen()).toEqual(['send:op1:done:claimed']);
    expect(machine.views()[0]!.id).toBe(id);
  });

  it('still reaches a bound toast under the key its starter began it with', () => {
    const { machine, screen } = setup();
    machine.start('redeem:t1', 'redeem');
    machine.bind('redeem:t1', 'receive:op1');
    expect(machine.get('redeem:t1')).toMatchObject({ key: 'receive:op1', phase: 'working' });
    machine.report('redeem:t1', 'failed', 'spent');
    expect(screen()).toEqual(['receive:op1:failed:spent']);
    // Started again, it is a new attempt: not the operation that failed.
    machine.start('redeem:t1', 'redeem again');
    expect(machine.get('receive:op1')).toBeUndefined();
    expect(machine.get('redeem:t1')).toMatchObject({ key: 'redeem:t1', phase: 'working' });
    machine.dismiss('redeem:t1');
    expect(machine.tracked()).toEqual([]);
  });

  it('does not start a bound payment again once it was seen to succeed', () => {
    const { machine, screen } = setup();
    machine.start('redeem:t1', 'redeem');
    machine.bind('redeem:t1', 'receive:op1');
    machine.report('receive:op1', 'done', 'received');
    advance(resultMs + 1);
    machine.start('redeem:t1', 'redeem');
    advance(spinnerDelayMs + 1);
    expect(screen()).toEqual([]);
  });

  it('holds a result that may belong to a toast not yet bound, and lands it there', () => {
    const { machine, screen } = setup();
    machine.start('pending:x', 'request', { unbound: { group: 'send' } });
    advance(spinnerDelayMs + minVisibleMs);
    // The send finished before its flow told the toast which send it is.
    machine.report('send:op1', 'done', 'claimed', { holdForGroup: 'send' });
    expect(screen()).toEqual(['pending:x:working:request']);
    machine.bind('pending:x', 'send:op1');
    expect(screen()).toEqual(['send:op1:done:claimed']);
  });

  it('merges the early result into what the bound toast showed, when told how', () => {
    const changes: ToastView<string>[][] = [];
    const machine = createPaymentToastMachine<string>({
      onChange: (views) => changes.push(views),
      merge: (own, early) => `${own}+${early}`,
    });
    machine.start('pending:x', 'request', { unbound: { group: 'send' } });
    advance(spinnerDelayMs + minVisibleMs);
    machine.report('send:op1', 'done', 'claimed', { holdForGroup: 'send' });
    machine.bind('pending:x', 'send:op1');
    expect(machine.views().map((v) => v.content)).toEqual(['request+claimed']);
  });

  it('gives a held result its own toast when it was another payment after all', () => {
    const { machine, screen } = setup();
    machine.start('pending:x', 'request', { unbound: { group: 'send' } });
    advance(spinnerDelayMs + minVisibleMs);
    machine.report('send:other', 'done', 'claimed', { holdForGroup: 'send' });
    expect(screen()).toEqual(['pending:x:working:request']);
    machine.bind('pending:x', 'send:op1');
    expect(screen()).toEqual(['send:op1:working:request', 'send:other:done:claimed']);
  });

  it('releases a held result when the unbound toast ends without being bound', () => {
    const { machine, screen } = setup();
    machine.start('pending:x', 'request', { unbound: { group: 'send' } });
    advance(spinnerDelayMs + minVisibleMs);
    machine.report('send:other', 'done', 'claimed', { holdForGroup: 'send' });
    machine.report('pending:x', 'failed', 'could not send');
    expect(screen()).toEqual(['pending:x:failed:could not send', 'send:other:done:claimed']);
  });

  it('merges into the starter toast a result that got a toast of its own first', () => {
    const { machine, screen } = setup();
    machine.start('pending:x', 'pay', { unbound: { group: 'melt' } });
    advance(spinnerDelayMs + minVisibleMs);
    machine.report('melt:q1', 'done', 'paid');
    expect(screen()).toHaveLength(2);
    machine.bind('pending:x', 'melt:q1');
    expect(screen()).toEqual(['melt:q1:done:paid']);
  });
});

describe('a payment in steps (swap, rebalance)', () => {
  it('is one toast whose wording follows the current step', () => {
    const { machine, drawn } = setup();
    machine.start('swap:g1', 'Moving to Mint B');
    advance(spinnerDelayMs + 30_000);
    machine.report('swap:g1', 'working', 'Moving to Mint C');
    advance(30_000);
    // No "1 of 2": a toast only ever shows the step it is on.
    machine.report('swap:g1', 'done', 'Swap complete');
    advance(resultMs);
    expect(drawn('swap:g1')).toEqual([
      'hidden',
      'working:Moving to Mint B',
      'working:Moving to Mint C',
      'done:Swap complete',
      'hidden',
    ]);
  });

  it('merges a final step that completes at once into the result', () => {
    const { machine, drawn } = setup();
    machine.start('swap:g1', 'Step one');
    // A long first step, then the last step starts and ends within a moment.
    advance(spinnerDelayMs + 45_000);
    machine.report('swap:g1', 'working', 'Step two');
    advance(40);
    machine.report('swap:g1', 'done', 'Swap complete');
    advance(resultMs);
    // "Step two" is never drawn: the toast goes from the long step to the result.
    expect(drawn('swap:g1')).toEqual([
      'hidden',
      'working:Step one',
      'done:Swap complete',
      'hidden',
    ]);
  });

  it('draws the next step only once it has lasted the spinner delay', () => {
    const { machine, screen } = setup();
    machine.start('swap:g1', 'Step one');
    advance(spinnerDelayMs + 45_000);
    machine.report('swap:g1', 'working', 'Step two');
    advance(spinnerDelayMs - 1);
    expect(screen()).toEqual(['swap:g1:working:Step one']);
    advance(1);
    expect(screen()).toEqual(['swap:g1:working:Step two']);
  });

  it('never draws steps that all end inside one minimum-visible window', () => {
    const { machine, drawn } = setup();
    machine.start('swap:g1', 'Step one');
    advance(spinnerDelayMs);
    advance(50);
    machine.report('swap:g1', 'working', 'Step two');
    advance(50);
    machine.report('swap:g1', 'working', 'Step three');
    advance(50);
    machine.report('swap:g1', 'done', 'Swap complete');
    advance(minVisibleMs + resultMs);
    expect(drawn('swap:g1')).toEqual([
      'hidden',
      'working:Step one',
      'done:Swap complete',
      'hidden',
    ]);
  });

  it('does not replay a completed step when it is reported again', () => {
    const { machine, drawn } = setup();
    machine.start('swap:g1', 'Step one');
    advance(spinnerDelayMs + minVisibleMs);
    machine.report('swap:g1', 'working', 'Step two');
    advance(spinnerDelayMs + minVisibleMs);
    machine.report('swap:g1', 'done', 'Swap complete');
    machine.report('swap:g1', 'working', 'Step one');
    machine.report('swap:g1', 'working', 'Step two');
    advance(minVisibleMs + resultMs);
    expect(drawn('swap:g1')).toEqual([
      'hidden',
      'working:Step one',
      'working:Step two',
      'done:Swap complete',
      'hidden',
    ]);
  });
});

describe('the transaction screen in front', () => {
  it('shows no toast for the transaction whose screen is focused', () => {
    const { machine, screen } = setup();
    machine.setFocus({ token: 'screen-1', keys: ['mint:q1'] });
    machine.start('mint:q1', 'receiving');
    advance(spinnerDelayMs);
    machine.report('mint:q1', 'done', 'received');
    advance(minVisibleMs);
    expect(screen()).toEqual([]);
    // Another payment's toast is not affected.
    machine.report('melt:q9', 'done', 'paid');
    expect(screen()).toEqual(['melt:q9:done:paid']);
  });

  it('is quiet only for that one payment: another that shares part of its key is shown', () => {
    const { machine, screen } = setup();
    // Deposit A of the reusable quote `q` is in front.
    machine.setFocus({ token: 'screen-1', keys: ['mint:m:q', 'mint:m:q:op-a'] });
    machine.report('mint:m:q:op-b', 'done', 'deposit b');
    machine.report('mint:other:q', 'done', 'same quote id, other mint');
    expect(screen()).toEqual([
      'mint:m:q:op-b:done:deposit b',
      'mint:other:q:done:same quote id, other mint',
    ]);
    machine.report('mint:m:q:op-a', 'done', 'deposit a');
    expect(screen()).toHaveLength(2);
  });

  it('stays quiet for a payment started from the focused screen before its ids are known', () => {
    const { machine, screen } = setup();
    machine.setFocus({ token: 'screen-1', keys: [] });
    machine.start('pending:x', 'pay', { fromFocus: true, unbound: { group: 'melt' } });
    advance(spinnerDelayMs);
    expect(screen()).toEqual([]);
    // A toast started elsewhere while that screen is up is shown.
    machine.start('pending:y', 'pay');
    advance(spinnerDelayMs);
    expect(screen()).toEqual(['pending:y:working:pay']);
  });

  it('shows the toast once the screen is left, if its time is not up', () => {
    const { machine, screen } = setup();
    machine.setFocus({ token: 'screen-1', keys: ['mint:q1'] });
    machine.report('mint:q1', 'done', 'received');
    advance(1000);
    machine.setFocus(null);
    expect(screen()).toEqual(['mint:q1:done:received']);
    // Its time ran while hidden: it closes when it would have anyway.
    advance(resultMs - 1000);
    expect(screen()).toEqual([]);
  });

  it('hides a toast already on screen when its transaction screen is opened', () => {
    const { machine, screen } = setup();
    machine.report('mint:q1', 'done', 'received');
    expect(screen()).toHaveLength(1);
    machine.setFocus({ token: 'screen-1', keys: ['mint:q1'] });
    expect(screen()).toEqual([]);
  });

  it('takes a toast off the screen once it is bound to the payment in front', () => {
    const { machine, screen } = setup();
    machine.setFocus({ token: 'screen-1', keys: ['send:op-7'] });
    machine.start('pending:x', 'pay');
    advance(spinnerDelayMs);
    expect(screen()).toHaveLength(1);
    machine.bind('pending:x', 'send:op-7');
    expect(screen()).toEqual([]);
  });

  it('shows a payment still in flight again when its screen is left', () => {
    const { machine, screen } = setup();
    machine.setFocus({ token: 'screen-1', keys: ['melt:q1'] });
    machine.start('melt:q1', 'pay');
    advance(spinnerDelayMs * 2);
    expect(screen()).toEqual([]);
    machine.setFocus(null);
    expect(screen()).toEqual(['melt:q1:working:pay']);
  });
});

describe('more toasts than fit on screen', () => {
  it('closes a success for room only once it has been in view its minimum time', () => {
    const { machine, screen, finished } = setup();
    for (const key of ['a', 'b', 'c']) {
      machine.report(key, 'done', 'ok');
      advance(100);
    }
    machine.report('d', 'done', 'ok');
    // `a` has been up 300 ms: nobody could have read it yet, so `d` waits.
    expect(screen()).toEqual(['a:done:ok', 'b:done:ok', 'c:done:ok']);
    expect(finished).toEqual([]);
    advance(minVisibleMs - 300 - 1);
    expect(screen()).toEqual(['a:done:ok', 'b:done:ok', 'c:done:ok']);
    advance(1);
    expect(screen()).toEqual(['b:done:ok', 'c:done:ok', 'd:done:ok']);
    expect(finished).toEqual(['a:done']);
    // Closed for room, it is still a result already told.
    machine.report('a', 'done', 'ok');
    expect(screen()).toEqual(['b:done:ok', 'c:done:ok', 'd:done:ok']);
  });

  it('holds a result back while the screen is full of failures, then gives it its full time', () => {
    const { machine, screen } = setup();
    for (const key of ['a', 'b', 'c']) {
      machine.report(key, 'failed', 'no');
      advance(1000);
    }
    machine.report('d', 'failed', 'no');
    expect(screen()).toEqual(['b:failed:no', 'c:failed:no', 'd:failed:no']);
    machine.report('e', 'done', 'ok');
    expect(screen()).toEqual(['b:failed:no', 'c:failed:no', 'd:failed:no']);
    expect(machine.get('e')?.phase).toBe('done');
    advance(1000);
    expect(screen()).toEqual(['c:failed:no', 'd:failed:no', 'e:done:ok']);
    advance(resultMs - 1);
    expect(screen()).toEqual(['e:done:ok']);
    advance(1);
    expect(screen()).toEqual([]);
  });

  it('queues a fourth failure: the limit holds for failures too, and each gets its full time', () => {
    const { machine, screen } = setup();
    for (const key of ['a', 'b', 'c', 'd', 'e']) machine.report(key, 'failed', 'no');
    expect(screen()).toEqual(['a:failed:no', 'b:failed:no', 'c:failed:no']);
    expect(machine.tracked().map((toast) => toast.key)).toEqual(['a', 'b', 'c', 'd', 'e']);
    advance(resultMs - 1);
    expect(screen()).toEqual(['a:failed:no', 'b:failed:no', 'c:failed:no']);
    advance(1);
    // In order, never more than three, and the two that waited start their time now.
    expect(screen()).toEqual(['d:failed:no', 'e:failed:no']);
    advance(resultMs - 1);
    expect(screen()).toEqual(['d:failed:no', 'e:failed:no']);
    advance(1);
    expect(screen()).toEqual([]);
  });

  it('puts the oldest spinner aside for a result, and brings it back with its own result', () => {
    const { machine, screen } = setup();
    for (const key of ['a', 'b', 'c']) machine.start(key, 'pay');
    advance(spinnerDelayMs);
    machine.report('d', 'failed', 'no');
    expect(screen()).toEqual(['b:working:pay', 'c:working:pay', 'd:failed:no']);
    expect(machine.get('a')?.phase).toBe('working');
    advance(resultMs);
    machine.report('a', 'done', 'paid');
    expect(screen()).toEqual(['a:done:paid', 'b:working:pay', 'c:working:pay']);
  });

  it('starts a fourth payment off screen when three are in flight, and tells its result', () => {
    const { machine, screen } = setup();
    for (const key of ['a', 'b', 'c', 'd']) machine.start(key, 'pay');
    advance(spinnerDelayMs);
    expect(screen()).toEqual(['a:working:pay', 'b:working:pay', 'c:working:pay']);
    machine.report('d', 'failed', 'no');
    expect(screen()).toEqual(['b:working:pay', 'c:working:pay', 'd:failed:no']);
  });

  it('never drops a payment that was set aside while it waits for its result, however many there are', () => {
    const { machine, screen } = setup();
    const keys = Array.from({ length: 60 }, (_unused, i) => `pay-${i}`);
    for (const key of keys) machine.start(key, 'pay');
    advance(spinnerDelayMs);
    expect(screen()).toHaveLength(3);
    expect(machine.tracked()).toHaveLength(60);
    // The first one set aside, long before the rest: its failure is still told.
    advance(workingMaxMs * 3);
    expect(machine.tracked()).toHaveLength(60);
    machine.report('pay-3', 'failed', 'no');
    expect(screen()).toContain('pay-3:failed:no');
  });

  it('keeps anything but a success that has been in view its minimum time', () => {
    const { machine } = setup();
    machine.start('a', 'pay');
    machine.report('b', 'failed', 'no');
    machine.report('c', 'done', 'ok');
    advance(spinnerDelayMs);
    const id = (key: string) => machine.views().find((view) => view.key === key)!.id;
    const kept = () => [machine.kept(id('a')), machine.kept(id('b')), machine.kept(id('c'))];
    expect(kept()).toEqual([true, true, true]);
    advance(minVisibleMs - spinnerDelayMs);
    expect(kept()).toEqual([true, true, false]);
  });
});

describe('a long queue of successes', () => {
  function setupSummarising() {
    const machine = createPaymentToastMachine<string>({
      onChange: () => undefined,
      // "n" for n payments; a summary is folded into the next as its count.
      summarise: (into, added) => String(Number(into ?? 0) + added.length),
    });
    const screen = () =>
      machine.views().map((v) => `${v.key.split(':')[0]}:${v.phase}:${v.content}`);
    return { machine, screen };
  }

  it('is told as one toast, while every failure is told on its own', () => {
    const { machine, screen } = setupSummarising();
    for (const key of ['f1', 'f2', 'f3', 'f4']) machine.report(key, 'failed', 'no');
    for (const key of ['s1', 's2', 's3', 's4', 's5']) machine.report(key, 'done', 'ok');
    // Three failures up; a fourth failure and five successes wait.
    expect(screen()).toEqual(['f1:failed:no', 'f2:failed:no', 'f3:failed:no']);
    expect(machine.tracked().map((toast) => toast.phase)).toEqual([
      'failed',
      'failed',
      'failed',
      'failed',
      'done',
    ]);
    advance(resultMs);
    expect(screen()).toEqual(['f4:failed:no', 'summary:done:5']);
    // Each success it stood for is told: a repeat of one shows nothing more.
    machine.report('s2', 'done', 'ok');
    expect(screen()).toEqual(['f4:failed:no', 'summary:done:5']);
  });

  it('lets a few successes wait their own turn', () => {
    const { machine, screen } = setupSummarising();
    for (const key of ['f1', 'f2', 'f3']) machine.report(key, 'failed', 'no');
    for (const key of ['s1', 's2', 's3']) machine.report(key, 'done', 'ok');
    advance(resultMs);
    expect(screen()).toEqual(['s1:done:ok', 's2:done:ok', 's3:done:ok']);
  });

  it('takes later successes into the summary that is still waiting', () => {
    const { machine, screen } = setupSummarising();
    for (const key of ['f1', 'f2', 'f3']) machine.report(key, 'failed', 'no');
    for (const key of ['s1', 's2', 's3', 's4']) machine.report(key, 'done', 'ok');
    advance(1000);
    machine.report('s5', 'done', 'ok');
    advance(resultMs);
    expect(screen()).toEqual(['summary:done:5']);
  });
});

describe('a result’s time runs only while it can be seen', () => {
  it('holds a failure hidden by its transaction screen, and shows it for its full time once the screen is left', () => {
    const { machine, screen } = setup();
    machine.setFocus({ token: 's1', keys: ['melt:q1'] });
    machine.start('melt:q1', 'pay');
    machine.report('melt:q1', 'failed', 'no');
    advance(resultMs * 10);
    expect(screen()).toEqual([]);
    expect(machine.get('melt:q1')?.phase).toBe('failed');

    machine.setFocus(null);
    expect(screen()).toEqual(['melt:q1:failed:no']);
    advance(resultMs - 1);
    expect(screen()).toEqual(['melt:q1:failed:no']);
    advance(1);
    expect(screen()).toEqual([]);
  });

  it('counts only the time a failure was actually in view, across screens coming and going', () => {
    const { machine, screen } = setup();
    machine.report('melt:q1', 'failed', 'no');
    advance(1000);
    machine.setFocus({ token: 's1', keys: ['melt:q1'] });
    advance(resultMs * 10);
    machine.setFocus(null);
    advance(resultMs - 1000 - 1);
    expect(screen()).toEqual(['melt:q1:failed:no']);
    advance(1);
    expect(screen()).toEqual([]);
  });

  it('lets a success run out behind the screen that is showing it', () => {
    const { machine, screen, finished } = setup();
    machine.setFocus({ token: 's1', keys: ['melt:q1'] });
    machine.report('melt:q1', 'done', 'paid');
    advance(resultMs);
    expect(finished).toEqual(['melt:q1:done']);
    machine.setFocus(null);
    expect(screen()).toEqual([]);
  });

  it('stops every result’s clock while the app is not active, and resumes it after', () => {
    const { machine, screen } = setup();
    machine.report('mint:q1', 'done', 'received');
    advance(1000);
    machine.setActive(false);
    machine.report('melt:q2', 'failed', 'no');
    advance(resultMs * 10);
    expect(screen()).toEqual(['mint:q1:done:received', 'melt:q2:failed:no']);

    machine.setActive(true);
    advance(resultMs - 1000 - 1);
    expect(screen()).toEqual(['mint:q1:done:received', 'melt:q2:failed:no']);
    advance(1);
    expect(screen()).toEqual(['melt:q2:failed:no']);
    advance(1000);
    expect(screen()).toEqual([]);
  });

  it('closes none of the results that arrived while the app was away before it was seen', () => {
    const { machine, screen, finished } = setup();
    machine.setActive(false);
    for (const key of ['a', 'b', 'c', 'd']) machine.report(key, 'done', 'ok');
    advance(resultMs * 20);
    // The fourth waits: making room would close one nobody has seen.
    expect(screen()).toEqual(['a:done:ok', 'b:done:ok', 'c:done:ok']);
    expect(finished).toEqual([]);
    expect(machine.tracked().map((toast) => toast.key)).toEqual(['a', 'b', 'c', 'd']);

    machine.setActive(true);
    expect(screen()).toEqual(['a:done:ok', 'b:done:ok', 'c:done:ok']);
    advance(minVisibleMs);
    // Seen its minimum time, the oldest gives its place to the one that waited.
    expect(screen()).toEqual(['b:done:ok', 'c:done:ok', 'd:done:ok']);
    expect(finished).toEqual(['a:done']);
    advance(resultMs);
    expect(finished.sort()).toEqual(['a:done', 'b:done', 'c:done', 'd:done']);
  });

  it('stops a result’s clock while another toast is over it on the stack', () => {
    const { machine, screen } = setup();
    machine.report('a', 'failed', 'no');
    const id = machine.views()[0]!.id;
    advance(1000);
    machine.setObscured(id, true);
    advance(resultMs * 10);
    expect(screen()).toEqual(['a:failed:no']);
    machine.setObscured(id, false);
    advance(resultMs - 1000 - 1);
    expect(screen()).toEqual(['a:failed:no']);
    advance(1);
    expect(screen()).toEqual([]);
  });

  it('does not close for room a success that sat behind another toast unseen', () => {
    const { machine, screen } = setup();
    machine.report('a', 'done', 'ok');
    machine.report('b', 'done', 'ok');
    machine.report('c', 'done', 'ok');
    const id = (key: string) => machine.views().find((view) => view.key === key)!.id;
    machine.setObscured(id('a'), true);
    machine.setObscured(id('b'), true);
    advance(minVisibleMs);
    machine.report('d', 'done', 'ok');
    // `c`, the one in front, was seen; `a` and `b` were not.
    expect(screen()).toEqual(['a:done:ok', 'b:done:ok', 'd:done:ok']);
  });

  it('keeps to the limit on screen when a hidden failure comes into view', () => {
    const { machine, screen } = setup();
    machine.setFocus({ token: 's1', keys: ['melt:q0'] });
    machine.report('melt:q0', 'failed', 'no');
    for (const key of ['a', 'b', 'c']) machine.report(key, 'failed', 'no');
    expect(screen()).toEqual(['a:failed:no', 'b:failed:no', 'c:failed:no']);
    machine.setFocus(null);
    // Still three: the failure that was behind its screen waits its turn.
    expect(screen()).toEqual(['a:failed:no', 'b:failed:no', 'c:failed:no']);
    expect(machine.get('melt:q0')?.phase).toBe('failed');
    advance(resultMs);
    expect(screen()).toEqual(['melt:q0:failed:no']);
    advance(resultMs - 1);
    expect(screen()).toEqual(['melt:q0:failed:no']);
    advance(1);
    expect(screen()).toEqual([]);
  });
});
