/**
 * @jest-environment node
 *
 * The Design System timeline's debug readout (`describeFrameState`) explains
 * the protocol state behind each frame, so it has to agree with the timeline
 * the same frame builds. Checked against `buildTimelineModel` for every mint
 * frame of every scenario, not against the readout's own helpers.
 */

import { buildTimelineModel } from 'wallet';

import {
  buildTimelineScenarios,
  describeFrameState,
} from '@/features/settings/screens/designSystemTimelineScenarios';

jest.mock('@/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { log: logger, cashuLog: logger, paymentLog: logger };
});

const NOW = 1_779_430_133_000;

const mintFrames = buildTimelineScenarios(NOW).flatMap((scenario) =>
  scenario.frames
    .filter((frame) => frame.historyEntry.type === 'mint')
    .map((frame, index) => ({
      name: `${scenario.id} · ${index}: ${frame.note}`,
      scenario: scenario.id,
      frame,
      model: buildTimelineModel({ ...frame, currentTime: NOW }),
      readout: describeFrameState(frame),
    }))
);

test('the scenarios still cover a receive the mint issued and the wallet could not restore', () => {
  const unrestored = mintFrames.filter((f) => f.scenario === 'mint-unrestored');
  expect(unrestored.map((f) => f.model.outcome.kind)).toEqual(['pending', 'pending', 'failed']);
});

describe.each(mintFrames)('$name', ({ frame, model, readout }) => {
  test('the readout calls the receive complete only when the timeline settled', () => {
    expect(readout.meaning).not.toBe('');
    expect(/receive is complete/.test(readout.meaning)).toBe(model.outcome.kind === 'settled');
  });

  // An onchain timeline's rows also follow the chain's confirmations, which
  // the quote state the readout names does not; its detail rows carry those.
  const lightning = frame.historyEntry.metadata?.method !== 'onchain';
  (lightning && model.outcome.kind !== 'failed' ? test : test.skip)(
    'the readout names the last quote state the timeline shows as reached',
    () => {
      const reached = model.steps.filter(
        (step) => step.stepType === 'complete' || step.stepType === 'success'
      );
      expect(readout.code).toBe(`MintQuoteState.${reached[reached.length - 1]?.state}`);
    }
  );
});

test('a receive that finished with nothing restored is explained as no ecash arriving', () => {
  const finished = mintFrames.find(
    (f) => f.scenario === 'mint-unrestored' && f.model.outcome.kind === 'failed'
  );
  expect(finished?.readout).toMatchObject({
    source: 'coco · mint operation',
    code: 'op.state = "finalized"',
    meaning: expect.stringMatching(/no proofs could be restored/),
  });
});

test('a frame whose quote the mint reports ISSUED, with nothing restored yet, shows both states', () => {
  const issued = mintFrames.find(
    (f) =>
      f.scenario === 'mint-unrestored' &&
      (f.frame.historyEntry as { remoteState?: unknown }).remoteState === 'ISSUED' &&
      f.model.outcome.kind === 'pending'
  );
  expect(issued?.readout).toMatchObject({
    source: expect.stringMatching(/^wallet · timeline state/),
    code: 'MintQuoteState.PAID',
    detail: expect.arrayContaining([{ label: 'mint quote', value: 'MintQuoteState.ISSUED' }]),
  });
});

test.each(mintFrames)(
  '$name: the readout names cashu-ts as the source only when the mint’s quote state is the one shown',
  ({ frame, readout }) => {
    const remote = (frame.historyEntry as { remoteState?: unknown }).remoteState;
    const differs =
      typeof remote === 'string' &&
      readout.code.startsWith('MintQuoteState.') &&
      readout.code !== `MintQuoteState.${remote}`;
    expect(readout.source.startsWith('cashu-ts')).toBe(
      readout.code.startsWith('MintQuoteState.') && !differs
    );
  }
);
