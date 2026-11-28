/**
 * The payment toast state machine: which toasts are on screen, in which phase,
 * and for how long. Pure (no React, no stores, no navigation): callers report
 * what they know about a payment under its key and read back the list of
 * toasts to draw. Every timing rule of the toast lives here.
 *
 * One toast per payment key, updated in place. Each toast keeps its own
 * timers, so nothing another toast does can move them.
 *
 *   start ──(result within spinnerDelay)──────────────► result
 *     │
 *     └─ spinnerDelay ─► working ─► handed-off ─┐
 *                           │  └──► slow ───────┼─ closeAfter ─► parked
 *                           │ (workingMax)      │                  │ result
 *                           ▼                   ▼                  ▼
 *                         done / failed ◄───────┴──────────────────┘
 *                           │  failed ─► done (a late success corrects it)
 *                           └─ resultMs ─► finished (remembered, never replayed)
 *
 * At most `maxVisible` toasts are on screen. One more makes room by closing the
 * oldest success; with none, a result puts the oldest spinner aside (parked:
 * its own result is still told) and a new spinner starts aside itself. A
 * failure is never taken off for room: a result that finds the screen full of
 * failures waits for the first of them to close.
 *
 * A result's time on screen (`resultMs`) counts only while the person can see
 * it. The clock of every result stops while the app is not active. A failure
 * hidden because its own transaction's screen is in front is held as well, and
 * is shown for its full time once that screen is left; a success hidden that
 * way runs out behind the screen, which is already showing it.
 *
 * A visible state stays at least `minVisibleMs`; reports that arrive sooner are
 * coalesced to the latest. New wording for the same spinner (the next step of
 * a swap) waits `spinnerDelayMs` like a start does, so a step that ends at
 * once is never drawn: it is merged into whatever follows it.
 */

import type { PaymentPhase } from 'wallet';

/** Phases a toast can be in. `cancelled` is never drawn: it dismisses. */
type ToastPhase = Exclude<PaymentPhase, 'cancelled'>;

interface ToastTiming {
  /**
   * A result that arrives within this of the start is shown with no spinner
   * first. The same wait applies to each later step of a spinner.
   */
  spinnerDelayMs: number;
  /** The least time any state stays on screen before the next replaces it. */
  minVisibleMs: number;
  /** How long a result (done / failed) stays before the toast closes. */
  resultMs: number;
  /** How long "waiting on the other side" / "taking long" stays before closing. */
  closeAfterMs: number;
  /** A spinner never outlives this: it turns `slow` and closes. */
  workingMaxMs: number;
}

export const TOAST_TIMING: ToastTiming = {
  spinnerDelayMs: 400,
  minVisibleMs: 600,
  resultMs: 3000,
  closeAfterMs: 3000,
  workingMaxMs: 2 * 60_000,
};

/** Results remembered after their toast closed, so a repeat is not shown again. */
const MAX_FINISHED = 50;
/** Payment toasts on screen at once. */
const MAX_VISIBLE = 3;
/** Toasts tracked off screen, waiting for their payment's result. */
const MAX_PARKED = 30;
/** Starter keys remembered after `bind`, so the starter still reaches its toast. */
const MAX_ALIASES = 100;

export interface ToastView<C> {
  /** Stable for the life of the toast, across re-keying. */
  id: string;
  key: string;
  phase: ToastPhase;
  content: C;
}

/** The transaction screen in front, if any: its toasts stay quiet. */
interface ToastFocus {
  /** Identifies this focused screen instance. */
  token: string;
  /** Ids (quote, operation, entry) of the transaction it shows. */
  ids: readonly string[];
}

interface ReportOptions {
  /** Ids of the payment (quote, operation, entry), matched against the focused screen. */
  ids?: readonly string[];
  /**
   * When the payment's own key is not known to any toast yet, hold this result
   * while an unbound toast of this group is still working: it may be that
   * toast's own, and `bind` hands it over.
   */
  holdForGroup?: string;
  /** When (ms epoch) a spinner should turn `slow`, if sooner than `workingMaxMs`. */
  slowAt?: number;
}

interface StartOptions {
  ids?: readonly string[];
  /** The key is only the starter's: the payment's real key comes with `bind`. */
  unbound?: { group: string };
  /** Started from the screen in focus: quiet while that screen stays in front. */
  fromFocus?: boolean;
  /** When (ms epoch) the spinner should turn `slow`, if sooner than `workingMaxMs`. */
  slowAt?: number;
}

interface MachineOptions<C> {
  timing?: Partial<ToastTiming>;
  /** How many toasts may be on screen at once; defaults to three. */
  maxVisible?: number;
  /**
   * The account whose payments these are, now. Every toast, and everything
   * remembered, belongs to the account it was created under: once this answers
   * another account, all of it is dropped before anything else is done.
   */
  owner?: () => string | null;
  /** The toasts to draw, oldest first. Called whenever the list changes. */
  onChange: (views: ToastView<C>[]) => void;
  /** A toast's payment ended and its toast is gone for good. */
  onFinished?: (toast: { key: string; phase: ToastPhase; content: C }) => void;
  /** Whether two contents draw the same; defaults to a JSON comparison. */
  sameContent?: (a: C, b: C) => boolean;
  /**
   * The content of a toast that `bind` lands an early result on: `own` is what
   * the toast showed, `early` what the result came with. Defaults to `early`.
   */
  merge?: (own: C, early: C) => C;
}

interface Shown<C> {
  phase: ToastPhase;
  content: C;
  /** When what is drawn last changed. */
  since: number;
  /** When this phase was first drawn: its lifetime is measured from here. */
  phaseSince: number;
}

interface Rec<C> {
  id: string;
  key: string;
  /** The account this toast was created under; no other account's event reaches it. */
  owner: string | null;
  ids: Set<string>;
  phase: ToastPhase;
  content: C;
  createdAt: number;
  /** When `phase` / `content` last changed. */
  knownSince: number;
  shown: Shown<C> | null;
  /** Off screen but tracked; only a result brings it back. */
  parked: boolean;
  /** A result with no room on screen yet: drawn as soon as a toast leaves. */
  waiting: boolean;
  /** How long the result now drawn has been in view, before the current stretch. */
  seenMs: number;
  /** When the current stretch in view began; null while it cannot be seen. */
  seenFrom: number | null;
  unboundGroup: string | null;
  focusToken: string | null;
  slowAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const isResult = (phase: ToastPhase) => phase === 'done' || phase === 'failed';

/** Whether a toast in `from` may move to `to`. A payment only moves forward,
 *  except that a success always wins over an earlier failure. */
function accepts(from: ToastPhase, to: ToastPhase): boolean {
  if (from === to) return true;
  switch (from) {
    case 'working':
      return true;
    case 'handed-off':
      return to === 'slow' || isResult(to);
    case 'slow':
      return isResult(to);
    case 'failed':
      return to === 'done';
    case 'done':
      return false;
  }
}

export function createPaymentToastMachine<C>(options: MachineOptions<C>) {
  const timing: ToastTiming = { ...TOAST_TIMING, ...options.timing };
  const maxVisible = options.maxVisible ?? MAX_VISIBLE;
  const sameContent =
    options.sameContent ?? ((a: C, b: C) => JSON.stringify(a) === JSON.stringify(b));
  const recs = new Map<string, Rec<C>>();
  const finished = new Map<string, ToastPhase>();
  const held = new Map<
    string,
    { group: string; phase: ToastPhase; content: C; ids?: readonly string[] }
  >();
  /** The key a toast was started under → the key `bind` gave it. */
  const aliases = new Map<string, string>();
  let focus: ToastFocus | null = null;
  /** Whether the app is in front: nothing is seen while it is not. */
  let active = true;
  let sequence = 0;
  let lastEmitted = '[]';
  let owner: string | null = options.owner?.() ?? null;

  /**
   * Called before anything is read or changed: when the account is no longer
   * the one these toasts were created under, none of them (nor what was held,
   * remembered or bound for them) is left for the new account's events to find.
   */
  function claim(): void {
    const now = options.owner?.() ?? null;
    if (now === owner) return;
    owner = now;
    for (const rec of [...recs.values()]) if (rec.owner !== now) remove(rec);
    held.clear();
    finished.clear();
    aliases.clear();
    emit();
  }

  const suppressed = (rec: Rec<C>) =>
    focus !== null && (rec.focusToken === focus.token || focus.ids.some((id) => rec.ids.has(id)));

  function views(): ToastView<C>[] {
    const list: ToastView<C>[] = [];
    const account = options.owner?.() ?? null;
    for (const rec of recs.values()) {
      if (!rec.shown || rec.owner !== account || suppressed(rec)) continue;
      list.push({ id: rec.id, key: rec.key, phase: rec.shown.phase, content: rec.shown.content });
    }
    return list;
  }

  let admitting = false;
  /** A toast left the screen: results that were waiting for room are drawn. */
  function admit(): void {
    if (admitting) return;
    admitting = true;
    try {
      for (const rec of [...recs.values()]) {
        if (rec.waiting && recs.get(rec.key) === rec) settle(rec);
      }
    } finally {
      admitting = false;
    }
  }

  function emit(): void {
    admit();
    const next = views();
    const signature = JSON.stringify(next);
    if (signature === lastEmitted) return;
    lastEmitted = signature;
    options.onChange(next);
  }

  function clearTimer(rec: Rec<C>): void {
    if (rec.timer !== null) clearTimeout(rec.timer);
    rec.timer = null;
  }

  function at(rec: Rec<C>, when: number, run: () => void): void {
    rec.timer = setTimeout(
      () => {
        rec.timer = null;
        claim();
        // Dropped with the account it belonged to: its timer does nothing.
        if (recs.get(rec.key) === rec) run();
        emit();
      },
      Math.max(0, when - Date.now())
    );
  }

  /** The key the toast started under `key` has now: its own, unless `bind` moved it. */
  function resolve(key: string): string {
    let current = key;
    for (let hops = 0; hops < 4; hops += 1) {
      const next = aliases.get(current);
      if (next === undefined) break;
      current = next;
    }
    return current;
  }

  function remember(key: string, phase: ToastPhase): void {
    finished.delete(key);
    finished.set(key, phase);
    for (const stale of [...finished.keys()].slice(0, -MAX_FINISHED)) finished.delete(stale);
  }

  function remove(rec: Rec<C>): void {
    clearTimer(rec);
    recs.delete(rec.key);
  }

  /** The payment ended and its toast leaves: it is not shown again. */
  function finish(rec: Rec<C>): void {
    remove(rec);
    remember(rec.key, rec.phase);
    options.onFinished?.({ key: rec.key, phase: rec.phase, content: rec.content });
    releaseHeld();
  }

  /** Off screen, still tracked: its result will bring it back. */
  function park(rec: Rec<C>): void {
    clearTimer(rec);
    rec.shown = null;
    rec.parked = true;
    rec.waiting = false;
    const parked = [...recs.values()].filter((r) => r.parked);
    for (const stale of parked.slice(0, -MAX_PARKED)) remove(stale);
    releaseHeld();
  }

  /**
   * Make room on screen for `rec`, which is about to be drawn. Returns false
   * when the screen is full of toasts that may not be taken off for it.
   */
  function makeRoom(rec: Rec<C>): boolean {
    // Its own transaction's screen is in front: it takes no room.
    if (suppressed(rec)) return true;
    const onScreen = () => [...recs.values()].filter((r) => r !== rec && r.shown && !suppressed(r));
    for (let others = onScreen(); others.length >= maxVisible; others = onScreen()) {
      const success = others.find((r) => r.shown!.phase === 'done' && r.phase === 'done');
      if (success) {
        finish(success);
        continue;
      }
      const spinner = isResult(rec.phase)
        ? others.find((r) => !isResult(r.shown!.phase) && !isResult(r.phase))
        : undefined;
      if (!spinner) return false;
      park(spinner);
    }
    return true;
  }

  function draw(rec: Rec<C>): void {
    const now = Date.now();
    const samePhase = rec.shown?.phase === rec.phase;
    rec.shown = {
      phase: rec.phase,
      content: rec.content,
      since: now,
      phaseSince: samePhase && rec.shown ? rec.shown.phaseSince : now,
    };
    if (!samePhase) {
      rec.seenMs = 0;
      rec.seenFrom = null;
    }
    rec.parked = false;
  }

  /** Bring what is drawn in line with what is known, and set the next timer. */
  function settle(rec: Rec<C>): void {
    clearTimer(rec);
    const now = Date.now();
    if (!rec.shown) {
      if (rec.parked) {
        if (!isResult(rec.phase)) return;
      } else if (rec.phase === 'working') {
        const spinnerAt = rec.createdAt + timing.spinnerDelayMs;
        if (now < spinnerAt) return at(rec, spinnerAt, () => settle(rec));
      }
      if (!makeRoom(rec)) {
        // A result waits for a toast to leave; a payment still in flight
        // stays off screen, and its result is told when it comes.
        if (isResult(rec.phase)) rec.waiting = true;
        else rec.parked = true;
        return;
      }
      rec.waiting = false;
      draw(rec);
    } else if (rec.shown.phase !== rec.phase || !sameContent(rec.shown.content, rec.content)) {
      const nextStep = rec.shown.phase === 'working' && rec.phase === 'working';
      const due = Math.max(
        rec.shown.since + timing.minVisibleMs,
        nextStep ? rec.knownSince + timing.spinnerDelayMs : 0
      );
      if (now < due) return at(rec, due, () => settle(rec));
      draw(rec);
    }
    const shown = rec.shown!;
    switch (shown.phase) {
      case 'working': {
        const slowAt = Math.min(
          rec.slowAt ?? Number.POSITIVE_INFINITY,
          shown.phaseSince + timing.workingMaxMs
        );
        return at(rec, slowAt, () => {
          rec.phase = 'slow';
          settle(rec);
          releaseHeld();
        });
      }
      case 'handed-off':
      case 'slow':
        return at(rec, shown.phaseSince + timing.closeAfterMs, () => park(rec));
      case 'done':
      case 'failed': {
        // The result's time counts only while it can be seen. A success
        // behind its own transaction's screen counts as seen there.
        const inView = active && (shown.phase === 'done' || !suppressed(rec));
        if (inView && rec.seenFrom === null) rec.seenFrom = now;
        if (!inView && rec.seenFrom !== null) {
          rec.seenMs += now - rec.seenFrom;
          rec.seenFrom = null;
        }
        if (rec.seenFrom === null) return;
        return at(rec, rec.seenFrom + timing.resultMs - rec.seenMs, () => finish(rec));
      }
    }
  }

  const waitingUnbound = (group: string) =>
    [...recs.values()].some(
      (rec) => rec.unboundGroup === group && rec.phase === 'working' && !rec.parked
    );

  /** Results held for an unbound toast that is no longer waiting get their own toast. */
  function releaseHeld(): void {
    for (const [key, result] of [...held]) {
      if (waitingUnbound(result.group)) continue;
      held.delete(key);
      report(key, result.phase, result.content, result.ids ? { ids: result.ids } : {});
    }
  }

  function create(key: string, phase: ToastPhase, content: C, opts: StartOptions): Rec<C> {
    sequence += 1;
    const rec: Rec<C> = {
      id: `payment-toast-${sequence}`,
      key,
      owner,
      ids: new Set(opts.ids ?? []),
      phase,
      content,
      createdAt: Date.now(),
      knownSince: Date.now(),
      shown: null,
      parked: false,
      waiting: false,
      seenMs: 0,
      seenFrom: null,
      unboundGroup: opts.unbound?.group ?? null,
      focusToken: opts.fromFocus ? (focus?.token ?? null) : null,
      slowAt: opts.slowAt ?? null,
      timer: null,
    };
    recs.set(key, rec);
    return rec;
  }

  /**
   * A payment begins: show its toast, spinning once `spinnerDelayMs` has passed
   * without a result. A payment already being shown is not started twice, and a
   * payment already seen to succeed is not shown again; one that failed or went
   * quiet starts afresh (a retry).
   */
  function start(key: string, content: C, opts: StartOptions = {}): void {
    claim();
    const current = resolve(key);
    const existing = recs.get(current);
    if (existing?.phase === 'working' || existing?.phase === 'done') return;
    if (!existing && finished.get(current) === 'done') return;
    if (existing) remove(existing);
    finished.delete(current);
    // A new attempt is a new payment: it is bound again when its id is known.
    aliases.delete(key);
    settle(create(key, 'working', content, opts));
    emit();
  }

  /**
   * What is now known about the payment `key`. Updates its toast in place; with
   * no toast, a result or a wait gets one of its own. `cancelled` dismisses.
   */
  function report(
    reported: string,
    phase: PaymentPhase,
    content: C,
    opts: ReportOptions = {}
  ): void {
    claim();
    const key = resolve(reported);
    if (phase === 'cancelled') return dismiss(key);
    const rec = recs.get(key);
    if (!rec) {
      const seen = finished.get(key);
      // Shown already, or a stale report about a payment that ended.
      if (seen !== undefined && !(seen === 'failed' && phase === 'done')) return;
      if (opts.holdForGroup !== undefined && waitingUnbound(opts.holdForGroup)) {
        held.set(key, {
          group: opts.holdForGroup,
          phase,
          content,
          ...(opts.ids ? { ids: opts.ids } : {}),
        });
        return;
      }
      finished.delete(key);
      const created = create(key, phase, content, opts.ids ? { ids: opts.ids } : {});
      // Nothing was on screen for it: there is no spinner to wait out.
      created.createdAt = Number.NEGATIVE_INFINITY;
      settle(created);
      return emit();
    }
    for (const id of opts.ids ?? []) rec.ids.add(id);
    if (opts.slowAt !== undefined) rec.slowAt = opts.slowAt;
    if (accepts(rec.phase, phase)) {
      if (rec.phase !== phase || !sameContent(rec.content, content)) rec.knownSince = Date.now();
      rec.phase = phase;
      rec.content = content;
      settle(rec);
      releaseHeld();
    }
    emit();
  }

  /**
   * The toast started under `from` belongs to the payment `to`. A result that
   * arrived for `to` before this (held, or in a toast of its own) lands on it.
   * `from` keeps reaching the toast afterwards, so its starter need not track
   * the new key.
   */
  function bind(from: string, to: string, ids: readonly string[] = []): void {
    claim();
    const rec = recs.get(from);
    if (!rec || from === to) return;
    aliases.set(from, to);
    for (const stale of [...aliases.keys()].slice(0, -MAX_ALIASES)) aliases.delete(stale);
    const other = recs.get(to);
    const early =
      held.get(to) ?? (other ? { phase: other.phase, content: other.content } : undefined);
    held.delete(to);
    if (other) remove(other);
    recs.delete(from);
    // Its result was already shown and closed in a toast of its own.
    if (!early && finished.get(to) === 'done') {
      clearTimer(rec);
      releaseHeld();
      return emit();
    }
    rec.key = to;
    rec.unboundGroup = null;
    for (const id of ids) rec.ids.add(id);
    recs.set(to, rec);
    if (early && accepts(rec.phase, early.phase)) {
      rec.phase = early.phase;
      rec.content = options.merge ? options.merge(rec.content, early.content) : early.content;
      rec.knownSince = Date.now();
    }
    settle(rec);
    releaseHeld();
    emit();
  }

  /** The payment was cancelled or cleared: its toast goes, and nothing is remembered. */
  function dismiss(dismissed: string): void {
    claim();
    const key = resolve(dismissed);
    const rec = recs.get(key);
    held.delete(key);
    if (!rec) return;
    remove(rec);
    releaseHeld();
    emit();
  }

  /** Every toast goes (profile switch): nothing carries over. */
  function dismissAll(): void {
    owner = options.owner?.() ?? null;
    for (const rec of [...recs.values()]) remove(rec);
    held.clear();
    finished.clear();
    aliases.clear();
    emit();
  }

  /**
   * The person removed the toast `id` (a swipe, a tap). A result is finished
   * with; a toast still in flight is only parked, so its result is still told.
   */
  function userDismissed(id: string): void {
    claim();
    const rec = [...recs.values()].find((r) => r.id === id);
    if (!rec || !rec.shown) return;
    if (isResult(rec.phase)) finish(rec);
    else park(rec);
    emit();
  }

  /**
   * Whether the toast `id` must not be taken off the screen to make room for
   * another: a payment still in flight, or a failure. A success may be.
   */
  function kept(id: string): boolean {
    const rec = [...recs.values()].find((r) => r.id === id);
    return !!rec?.shown && rec.shown.phase !== 'done';
  }

  /** Which transaction screen is in front; null when none is. */
  function setFocus(next: ToastFocus | null): void {
    claim();
    focus = next;
    seenAgain();
    emit();
  }

  /** Whether the app is in front. While it is not, no result's time runs. */
  function setActive(next: boolean): void {
    claim();
    if (active === next) return;
    active = next;
    seenAgain();
    emit();
  }

  /**
   * What the person can see changed (a transaction screen came or went, the
   * app left or returned): each result's clock stops or resumes, and a toast
   * that came into view keeps to the limit on screen.
   */
  function seenAgain(): void {
    for (const rec of [...recs.values()]) {
      if (recs.get(rec.key) !== rec || !rec.shown) continue;
      if (!suppressed(rec) && !makeRoom(rec)) continue;
      if (isResult(rec.shown.phase)) settle(rec);
    }
  }

  /** What is known about the payment `key`, on screen or not; undefined when it has no toast. */
  function get(key: string): { key: string; phase: ToastPhase; content: C } | undefined {
    claim();
    const rec = recs.get(resolve(key));
    return rec ? { key: rec.key, phase: rec.phase, content: rec.content } : undefined;
  }

  /** Every payment with a toast, on screen or not, oldest first. */
  function tracked(): { key: string; phase: ToastPhase; content: C }[] {
    claim();
    return [...recs.values()].map((rec) => ({
      key: rec.key,
      phase: rec.phase,
      content: rec.content,
    }));
  }

  return {
    start,
    report,
    bind,
    dismiss,
    dismissAll,
    userDismissed,
    kept,
    setFocus,
    setActive,
    views,
    get,
    tracked,
  };
}
