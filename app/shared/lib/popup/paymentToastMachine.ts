/**
 * The payment toast state machine: which toasts are on screen, in which phase,
 * and for how long. Pure (no React, no stores, no navigation): callers report
 * what they know about a payment under its key and read back the list of
 * toasts to draw. Every timing rule of the toast lives here.
 *
 * One toast per payment key, updated in place. The key is the payment's exact
 * identity (`toastKey`): nothing else matches a report, a result or a
 * transaction screen to a toast.
 *
 *   start ──(result within spinnerDelay)──────────────► result
 *     │
 *     └─ spinnerDelay ─► working ─► handed-off ─┐
 *                           │  └──► slow ───────┼─ closeAfter ─► parked
 *                           │ (workingMax)      │                  │ result
 *                           ▼                   ▼                  ▼
 *                         done / failed ◄───────┴──────────────────┘
 *                           │  failed ─► done (a late success corrects it)
 *                           └─ resultMs in view ─► finished (never replayed)
 *
 * A record is in one of three places:
 *   - on screen (`shown`): at most `maxVisible`, whatever their phase;
 *   - queued: it wants the screen and waits, in order, for room, or for its
 *     own transaction's screen to be left;
 *   - parked: a payment in flight that is off the screen. Only its result
 *     brings it back, and it is never dropped while it waits for one.
 *
 * Nothing is taken off before the person could have seen it. A result's time
 * (`resultMs`) counts only while it is in view: the app active, and the toast
 * on the stack with nothing over it (`setObscured`). Room is made by closing a
 * success only once it has been in view `minVisibleMs`, or by putting a
 * spinner aside for a result; a failure is never taken off for room. A result
 * that finds no room waits in the queue. A long queue of successes is told as
 * one (`summarise`); every failure is told on its own.
 *
 * A toast whose own transaction's screen is in front is not drawn. The screen
 * is showing it: a success's time runs out there, a wait notice closes there.
 * A failure is held, and shown for its full time once the screen is left.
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
  /**
   * The least time any state stays on screen before the next replaces it, and
   * the least time a success is in view before it may be closed for room.
   */
  minVisibleMs: number;
  /** How long a result (done / failed) is in view before the toast closes. */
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
/** Payment toasts on screen at once, whatever their phase. */
const MAX_VISIBLE = 3;
/** Successes waiting for the screen before they are told as one. */
const MAX_QUEUED_SUCCESSES = 3;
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
  /** The toast keys of the one transaction it shows: its exact identity. */
  keys: readonly string[];
}

interface ReportOptions {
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
  /**
   * One toast for several successes that are waiting for the screen: `into`
   * is the summary so far (null for a new one), `added` the successes it now
   * also tells. Without it every success waits its own turn.
   */
  summarise?: (into: C | null, added: C[]) => C;
}

interface Shown<C> {
  phase: ToastPhase;
  content: C;
  /** When what is drawn last changed. */
  since: number;
}

interface Rec<C> {
  id: string;
  key: string;
  /** The account this toast was created under; no other account's event reaches it. */
  owner: string | null;
  phase: ToastPhase;
  content: C;
  createdAt: number;
  /** When `phase` / `content` last changed. */
  knownSince: number;
  /** What is on screen for it; null while it is queued, parked or not yet due. */
  shown: Shown<C> | null;
  /** Wants the screen: waiting for room, or for its own transaction's screen to be left. */
  queued: boolean;
  /** In flight and off the screen; only a result brings it back. */
  parked: boolean;
  /** On the stack but not to be seen: another toast is over it, or the stack is gone. */
  obscured: boolean;
  /**
   * When the current phase was first shown (on the toast, or on its own
   * transaction's screen): a spinner's and a wait notice's life is measured
   * from here.
   */
  phaseShownAt: number | null;
  /** How long the result has been in view, before the current stretch. */
  seenMs: number;
  /** When the current stretch in view began; null while it cannot be seen. */
  seenFrom: number | null;
  /** Tells several successes as one (`summarise`). */
  summary: boolean;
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
  const held = new Map<string, { group: string; phase: ToastPhase; content: C }>();
  /** The key a toast was started under → the key `bind` gave it. */
  const aliases = new Map<string, string>();
  let focus: ToastFocus | null = null;
  /** Whether the app is in front: nothing is seen while it is not. */
  let active = true;
  let sequence = 0;
  let lastEmitted = '[]';
  let owner: string | null = options.owner?.() ?? null;
  /** Wakes the queue when a success on screen has been in view long enough to make room. */
  let roomTimer: ReturnType<typeof setTimeout> | null = null;

  function forgetAll(): void {
    held.clear();
    finished.clear();
    aliases.clear();
    if (roomTimer !== null) clearTimeout(roomTimer);
    roomTimer = null;
  }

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
    forgetAll();
    emit();
  }

  /** Its own transaction's screen is in front: that screen shows it. */
  const suppressed = (rec: Rec<C>) =>
    focus !== null && (rec.focusToken === focus.token || focus.keys.includes(rec.key));

  function views(): ToastView<C>[] {
    const list: ToastView<C>[] = [];
    const account = options.owner?.() ?? null;
    for (const rec of recs.values()) {
      if (!rec.shown || rec.owner !== account) continue;
      list.push({ id: rec.id, key: rec.key, phase: rec.shown.phase, content: rec.shown.content });
    }
    return list;
  }

  /** How long the result of `rec` has been in view. */
  const seen = (rec: Rec<C>, now: number) =>
    rec.seenMs + (rec.seenFrom === null ? 0 : now - rec.seenFrom);

  /** A success on screen that has been in view long enough to be closed for room. */
  const mayClose = (rec: Rec<C>, now: number) =>
    rec.shown?.phase === 'done' && rec.phase === 'done' && seen(rec, now) >= timing.minVisibleMs;

  let admitting = false;
  /** The queue, in order: each record takes the screen if it now may. */
  function admit(): void {
    if (admitting) return;
    admitting = true;
    try {
      for (const rec of [...recs.values()]) {
        if (rec.queued && recs.get(rec.key) === rec) settle(rec);
      }
      summariseQueue();
    } finally {
      admitting = false;
    }
  }

  /**
   * Successes still waiting for room, beyond the few that wait their own
   * turn, are told as one toast: the queue stays short however many payments
   * arrive. A failure is never folded in.
   */
  function summariseQueue(): void {
    if (!options.summarise) return;
    const waiting = [...recs.values()].filter(
      (rec) => rec.queued && rec.phase === 'done' && !suppressed(rec)
    );
    const into = waiting.find((rec) => rec.summary);
    const single = waiting.filter((rec) => !rec.summary);
    if (single.length <= MAX_QUEUED_SUCCESSES && !(into && single.length > 0)) return;
    for (const rec of single) {
      remove(rec);
      remember(rec.key, 'done');
    }
    const content = options.summarise(
      into?.content ?? null,
      single.map((rec) => rec.content)
    );
    if (into) {
      into.content = content;
      into.knownSince = Date.now();
      return;
    }
    sequence += 1;
    const summary = create(`summary:${sequence}`, 'done', content, {});
    summary.summary = true;
    summary.queued = true;
  }

  /** Wake the queue when the next success on screen may be closed for room. */
  function scheduleRoom(): void {
    if (roomTimer !== null) clearTimeout(roomTimer);
    roomTimer = null;
    if (![...recs.values()].some((rec) => rec.queued && !suppressed(rec))) return;
    const now = Date.now();
    let when = Number.POSITIVE_INFINITY;
    for (const rec of recs.values()) {
      if (rec.shown?.phase !== 'done' || rec.phase !== 'done' || rec.seenFrom === null) continue;
      when = Math.min(when, rec.seenFrom + timing.minVisibleMs - rec.seenMs);
    }
    if (when === Number.POSITIVE_INFINITY || when <= now) return;
    roomTimer = setTimeout(() => {
      roomTimer = null;
      claim();
      emit();
    }, when - now);
  }

  function emit(): void {
    admit();
    scheduleRoom();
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

  /**
   * Off screen, still tracked: its result will bring it back. A parked record
   * is waiting for a payment's result, so it is kept until that result comes.
   */
  function park(rec: Rec<C>): void {
    rec.shown = null;
    rec.queued = false;
    rec.parked = true;
    settle(rec);
    releaseHeld();
  }

  /**
   * Make room on screen for `rec`, which is about to be drawn. Returns false
   * when no toast on screen may be taken off for it yet.
   */
  function makeRoom(rec: Rec<C>): boolean {
    const onScreen = () => [...recs.values()].filter((r) => r !== rec && r.shown);
    for (let others = onScreen(); others.length >= maxVisible; others = onScreen()) {
      const now = Date.now();
      const success = others.find((r) => mayClose(r, now));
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
    rec.shown = { phase: rec.phase, content: rec.content, since: now };
    rec.queued = false;
    rec.parked = false;
    rec.phaseShownAt ??= now;
  }

  /** What is known about the payment changed: a new phase starts its clocks afresh. */
  function know(rec: Rec<C>, phase: ToastPhase, content: C): void {
    if (rec.phase !== phase || !sameContent(rec.content, content)) rec.knownSince = Date.now();
    if (rec.phase !== phase) {
      rec.phaseShownAt = null;
      rec.seenMs = 0;
      rec.seenFrom = null;
    }
    rec.phase = phase;
    rec.content = content;
  }

  /**
   * Bring where the toast is, and what it draws, in line with what is known
   * and with what the person can see, and set its next timer.
   */
  function settle(rec: Rec<C>): void {
    clearTimer(rec);
    const now = Date.now();
    const quiet = suppressed(rec);
    if (rec.shown && quiet) {
      // Its own transaction's screen came to the front: that screen shows it.
      rec.shown = null;
      rec.queued = true;
    }
    if (!rec.shown) {
      if (rec.parked && isResult(rec.phase)) {
        rec.parked = false;
        rec.queued = true;
      }
      if (!rec.parked && !rec.queued && rec.phase === 'working') {
        const spinnerAt = rec.createdAt + timing.spinnerDelayMs;
        if (now < spinnerAt) return at(rec, spinnerAt, () => settle(rec));
      }
      if (!rec.parked) {
        if (quiet) {
          rec.queued = true;
          rec.phaseShownAt ??= now;
        } else if (makeRoom(rec)) {
          draw(rec);
        } else if (isResult(rec.phase)) {
          // A result waits its turn: it is drawn as soon as there is room.
          rec.queued = true;
        } else {
          // A payment still in flight stays off screen, and its result is
          // told when it comes.
          rec.queued = false;
          rec.parked = true;
        }
      }
    } else if (rec.shown.phase !== rec.phase || !sameContent(rec.shown.content, rec.content)) {
      const nextStep = rec.shown.phase === 'working' && rec.phase === 'working';
      const due = Math.max(
        rec.shown.since + timing.minVisibleMs,
        nextStep ? rec.knownSince + timing.spinnerDelayMs : 0
      );
      if (now < due) return at(rec, due, () => settle(rec));
      draw(rec);
    }
    // The clocks follow what is drawn; off screen, what is known.
    const phase = rec.shown?.phase ?? rec.phase;
    switch (phase) {
      case 'working': {
        const slowAt = Math.min(
          rec.slowAt ?? Number.POSITIVE_INFINITY,
          (rec.phaseShownAt ?? rec.knownSince) + timing.workingMaxMs
        );
        return at(rec, slowAt, () => {
          know(rec, 'slow', rec.content);
          settle(rec);
          releaseHeld();
        });
      }
      case 'handed-off':
      case 'slow':
        // Off screen for want of room it is parked already, with nothing to close.
        if (rec.phaseShownAt === null || rec.parked) return;
        return at(rec, rec.phaseShownAt + timing.closeAfterMs, () => park(rec));
      case 'done':
      case 'failed': {
        // The result's time counts only while it can be seen: on the stack
        // with nothing over it, or (a success) on its own transaction's screen.
        const inView =
          active && (rec.shown ? !rec.obscured : rec.queued && quiet && phase === 'done');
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
      report(key, result.phase, result.content);
    }
  }

  function create(key: string, phase: ToastPhase, content: C, opts: StartOptions): Rec<C> {
    sequence += 1;
    const rec: Rec<C> = {
      id: `payment-toast-${sequence}`,
      key,
      owner,
      phase,
      content,
      createdAt: Date.now(),
      knownSince: Date.now(),
      shown: null,
      queued: false,
      parked: false,
      obscured: false,
      phaseShownAt: null,
      seenMs: 0,
      seenFrom: null,
      summary: false,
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
      const told = finished.get(key);
      // Shown already, or a stale report about a payment that ended.
      if (told !== undefined && !(told === 'failed' && phase === 'done')) return;
      if (opts.holdForGroup !== undefined && waitingUnbound(opts.holdForGroup)) {
        held.set(key, { group: opts.holdForGroup, phase, content });
        return;
      }
      finished.delete(key);
      const created = create(key, phase, content, {});
      // Nothing was on screen for it: there is no spinner to wait out.
      created.createdAt = Number.NEGATIVE_INFINITY;
      settle(created);
      return emit();
    }
    if (opts.slowAt !== undefined) rec.slowAt = opts.slowAt;
    if (accepts(rec.phase, phase)) {
      know(rec, phase, content);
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
  function bind(from: string, to: string): void {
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
    recs.set(to, rec);
    if (early && accepts(rec.phase, early.phase)) {
      know(
        rec,
        early.phase,
        options.merge ? options.merge(rec.content, early.content) : early.content
      );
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
    forgetAll();
    emit();
  }

  const byId = (id: string) => [...recs.values()].find((rec) => rec.id === id);

  /**
   * The person removed the toast `id` (a swipe, a tap), or the stack closed it
   * for room when `kept` allowed. A result is finished with; a toast still in
   * flight is only parked, so its result is still told.
   */
  function userDismissed(id: string): void {
    claim();
    const rec = byId(id);
    if (!rec || !rec.shown) return;
    if (isResult(rec.phase)) finish(rec);
    else park(rec);
    emit();
  }

  /**
   * Whether the toast `id` must not be taken off the screen to make room for
   * another: anything but a success that has been in view its minimum time.
   */
  function kept(id: string): boolean {
    const rec = byId(id);
    return !!rec?.shown && !mayClose(rec, Date.now());
  }

  /**
   * What the person can see changed (a transaction screen came or went, the
   * app left or returned, the stack changed): every toast takes or leaves the
   * screen as it now should, and each result's clock stops or resumes.
   */
  function seenAgain(): void {
    for (const rec of [...recs.values()]) if (recs.get(rec.key) === rec) settle(rec);
    emit();
  }

  /** Which transaction screen is in front; null when none is. */
  function setFocus(next: ToastFocus | null): void {
    claim();
    focus = next;
    seenAgain();
  }

  /** Whether the app is in front. While it is not, no result's time runs. */
  function setActive(next: boolean): void {
    claim();
    if (active === next) return;
    active = next;
    seenAgain();
  }

  /**
   * Whether the toast `id`, though on the stack, cannot be seen: another toast
   * is over it, or the stack is not mounted. Its result's time stops meanwhile.
   */
  function setObscured(id: string, obscured: boolean): void {
    claim();
    const rec = byId(id);
    if (!rec || rec.obscured === obscured) return;
    rec.obscured = obscured;
    settle(rec);
    emit();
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
    setObscured,
    views,
    get,
    tracked,
  };
}
