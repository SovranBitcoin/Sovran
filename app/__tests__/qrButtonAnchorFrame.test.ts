/** @jest-environment node */
import {
  getQRButtonAnchor,
  publishQRButtonAnchor,
  restingTop,
  setBootSplashHandoff,
  setQRButtonAnchor,
  setQRButtonFrame,
} from '@/shared/lib/qrButtonAnchor';

/**
 * Where the boot splash docks. The numbers are from a zoomed iPhone (320 pt
 * wide): the QR button lies 336 pt below the top of the wallet's scroll
 * content, and iOS rests that content under a transparent header.
 */
const HEADER = 92;
const BUTTON = { x: 128, y: 336, width: 64, height: 64 };

type Rect = { x: number; y: number; width: number; height: number };
type Report = (...rect: number[]) => void;
const report = (rect: Rect, cb: Report) => cb(rect.x, rect.y, rect.width, rect.height);
function view(inWindow: Rect, inFrame: Rect = inWindow) {
  const state = { inWindow, inFrame };
  return Object.assign(state, {
    measureInWindow: jest.fn((cb: Report) => report(state.inWindow, cb)),
    measureLayout: jest.fn((_relativeTo: unknown, cb: Report) => report(state.inFrame, cb)),
  });
}
const content = (y: number, width = 320) => view({ x: 0, y, width, height: 400 });

beforeEach(() => {
  setQRButtonFrame(null);
  setQRButtonAnchor(null);
  setBootSplashHandoff(false);
});

describe('the top of the wallet content at rest', () => {
  it('is the header’s bottom while the measurement has not caught up with the system inset', () => {
    expect(restingTop(0, HEADER)).toBe(HEADER);
  });

  it('is the measured figure once that includes the inset, which is the system’s own', () => {
    expect(restingTop(96.5, HEADER)).toBe(96.5);
    expect(restingTop(88, HEADER)).toBe(88);
  });

  it('is the measured figure where the header’s space is part of the layout', () => {
    expect(restingTop(0, null)).toBe(0);
    expect(restingTop(80, null)).toBe(80);
  });
});

describe('the QR button’s place on screen', () => {
  it('is its window measurement when nothing says what it scrolls in', () => {
    publishQRButtonAnchor(view({ ...BUTTON, y: 465 }), 11);
    expect(getQRButtonAnchor()).toEqual({ ...BUTTON, y: 465, borderRadius: 11 });
  });

  it('is below the header on iOS even before the scroll view reports its inset', () => {
    // Measured in the window the button reads 336: the content at the scroll view’s top.
    const button = view(BUTTON, BUTTON);
    setQRButtonFrame({ node: content(0), insetTop: HEADER });
    publishQRButtonAnchor(button, 11);
    expect(getQRButtonAnchor()).toEqual({ ...BUTTON, y: HEADER + 336, borderRadius: 11 });
    expect(button.measureInWindow).not.toHaveBeenCalled();
  });

  it('uses the measured top once it includes the inset', () => {
    setQRButtonFrame({ node: content(96.5), insetTop: HEADER });
    publishQRButtonAnchor(view(BUTTON), 11);
    expect(getQRButtonAnchor()?.y).toBe(96.5 + 336);
  });

  it('is where the layout puts it on Android, header space included', () => {
    setQRButtonFrame({ node: content(0), insetTop: null });
    publishQRButtonAnchor(view(BUTTON, { ...BUTTON, y: 336 + 80 }), 11);
    expect(getQRButtonAnchor()?.y).toBe(416);
  });

  it('follows the button when the content above it grows', () => {
    const button = view(BUTTON);
    setQRButtonFrame({ node: content(0), insetTop: HEADER });
    publishQRButtonAnchor(button, 11);
    button.inFrame = { ...BUTTON, y: 373 };
    publishQRButtonAnchor(button, 11);
    expect(getQRButtonAnchor()?.y).toBe(HEADER + 373);
  });

  it('keeps the content’s top while the wallet scales in, and still follows the button', () => {
    const frame = content(96);
    const button = view(BUTTON);
    setQRButtonFrame({ node: frame, insetTop: HEADER });
    publishQRButtonAnchor(button, 11);

    // The entrance scales the wallet by 1.08 about the screen’s centre, and a
    // window measurement includes that: the content’s top appears to move.
    setBootSplashHandoff(true);
    frame.inWindow = { x: -12.8, y: 76, width: 345.6, height: 432 };
    button.inFrame = { ...BUTTON, y: 373 };
    publishQRButtonAnchor(button, 11);
    expect(getQRButtonAnchor()).toEqual({ ...BUTTON, y: 96 + 373, borderRadius: 11 });
    expect(frame.measureInWindow).toHaveBeenCalledTimes(1);
  });

  it('measures the content again for the next splash', () => {
    const frame = content(96);
    setQRButtonFrame({ node: frame, insetTop: HEADER });
    publishQRButtonAnchor(view(BUTTON), 11);
    setBootSplashHandoff(true);
    setBootSplashHandoff(false);
    frame.inWindow = { ...frame.inWindow, y: 110 };
    publishQRButtonAnchor(view(BUTTON), 11);
    expect(getQRButtonAnchor()?.y).toBe(110 + 336);
  });

  it('measures a different scroll content afresh, even mid-handoff', () => {
    setQRButtonFrame({ node: content(96), insetTop: HEADER });
    publishQRButtonAnchor(view(BUTTON), 11);
    setBootSplashHandoff(true);
    setQRButtonFrame({ node: content(120), insetTop: HEADER });
    publishQRButtonAnchor(view(BUTTON), 11);
    expect(getQRButtonAnchor()?.y).toBe(120 + 336);
  });
});
