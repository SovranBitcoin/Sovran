// ---------------------------------------------------------------------------
// A relay test double that ENFORCES filters the way a real relay does.
//
// Payment-ingress tests need a relay that really leaves out what a filter
// excludes: a wrap below `since` is not sent, `kinds`/`authors`/`#p` are
// matched, `limit` keeps the newest by `created_at`, and an event stored later
// reaches the subscriptions open at that moment (and only those it matches).
// A test that hand-feeds frames cannot show that a narrowed REQ loses money.
//
// One `FilteringRelays` holds the relays of a test, by URL. `Socket` is the
// WebSocket constructor to inject; each socket it builds talks to the relay at
// its URL. A relay can be `offline` (connections fail), `silent` (connects and
// never answers) or `slowMs` (answers after a delay), and can drop its sockets.
// ---------------------------------------------------------------------------

export type StoredEvent = {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
  sig: string;
};

type Filter = {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
} & Record<string, unknown>;

function matches(event: StoredEvent, filter: Filter): boolean {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (typeof filter.since === 'number' && event.created_at < filter.since) return false;
  if (typeof filter.until === 'number' && event.created_at > filter.until) return false;
  for (const [key, wanted] of Object.entries(filter)) {
    if (!key.startsWith('#') || !Array.isArray(wanted)) continue;
    const name = key.slice(1);
    const has = event.tags.some((tag) => tag[0] === name && wanted.includes(tag[1]));
    if (!has) return false;
  }
  return true;
}

/** NIP-01 order: newest first, lowest id first on a tie. */
const newestFirst = (a: StoredEvent, b: StoredEvent) =>
  b.created_at - a.created_at || (a.id < b.id ? -1 : 1);

export class FilteringRelay {
  readonly stored: StoredEvent[] = [];
  /** Every REQ received, in order: `[subId, ...filters]`. */
  readonly reqs: unknown[][] = [];
  readonly closes: string[] = [];
  offline = false;
  silent = false;
  slowMs = 0;
  /** Cap on stored events per filter when the filter sends no `limit` (NIP-11 `default_limit`). */
  defaultLimit = Infinity;
  /** Cap on any filter's `limit` (NIP-11 `max_limit`). */
  maxLimit = Infinity;
  readonly sockets = new Set<RelaySocket>();

  constructor(readonly url: string) {}

  /** Put an event in the relay's store without telling anyone (it was stored while nobody listened). */
  store(...events: StoredEvent[]): void {
    this.stored.push(...events);
  }

  /** Store an event and push it to every open subscription it matches, as a relay does on arrival. */
  publish(event: StoredEvent): void {
    this.stored.push(event);
    for (const socket of this.sockets) socket.deliverLive(event);
  }

  /** Close every socket from the relay's side. */
  dropSockets(): void {
    for (const socket of [...this.sockets]) socket.serverClose();
  }

  /**
   * Kill every open socket WITHOUT telling the client, as a NAT mapping that
   * expired while the phone slept does: nothing sent on it is heard, nothing
   * arrives on it, and no close event fires. New sockets work.
   */
  killSocketsSilently(): void {
    for (const socket of this.sockets) socket.dead = true;
  }

  query(filters: Filter[]): StoredEvent[] {
    const out = new Map<string, StoredEvent>();
    for (const filter of filters) {
      const limit = Math.min(
        typeof filter.limit === 'number' ? filter.limit : this.defaultLimit,
        this.maxLimit,
      );
      const hits = this.stored.filter((event) => matches(event, filter)).sort(newestFirst);
      for (const event of hits.slice(0, limit)) out.set(event.id, event);
    }
    return [...out.values()].sort(newestFirst);
  }

  /** The filters of the REQs received, flattened, for assertions on what was asked. */
  filtersAsked(): Filter[] {
    return this.reqs.flatMap((req) => req.slice(1) as Filter[]);
  }
}

class RelaySocket {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  private readonly subs = new Map<string, Filter[]>();
  private closed = false;
  /** Dead without knowing it: see `FilteringRelay.killSocketsSilently`. */
  dead = false;

  constructor(
    readonly relay: FilteringRelay,
    readonly url: string,
  ) {
    relay.sockets.add(this);
    queueMicrotask(() => {
      if (this.closed) return;
      if (relay.offline) {
        this.closed = true;
        relay.sockets.delete(this);
        this.onerror?.({});
        this.onclose?.({});
        return;
      }
      this.onopen?.({});
    });
  }

  send(raw: string): void {
    if (this.closed) throw new Error('socket closed');
    if (this.dead) return;
    const frame = JSON.parse(raw) as unknown[];
    if (frame[0] === 'CLOSE') {
      this.relay.closes.push(frame[1] as string);
      this.subs.delete(frame[1] as string);
      return;
    }
    if (frame[0] !== 'REQ') return;
    const subId = frame[1] as string;
    const filters = frame.slice(2) as Filter[];
    this.relay.reqs.push([subId, ...filters]);
    if (this.relay.silent) return;
    const answer = () => {
      if (this.closed) return;
      this.subs.set(subId, filters);
      for (const event of this.relay.query(filters)) this.emit(['EVENT', subId, event]);
      this.emit(['EOSE', subId]);
    };
    // Never inside `send`: a real socket delivers on a later turn.
    if (this.relay.slowMs > 0) setTimeout(answer, this.relay.slowMs);
    else queueMicrotask(answer);
  }

  deliverLive(event: StoredEvent): void {
    if (this.closed || this.dead || this.relay.silent) return;
    for (const [subId, filters] of this.subs) {
      if (filters.some((filter) => matches(event, filter))) this.emit(['EVENT', subId, event]);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.relay.sockets.delete(this);
  }

  serverClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.relay.sockets.delete(this);
    this.onclose?.({});
  }

  /** Send a raw frame from the relay's side (a hostile relay says what it likes). */
  emit(frame: unknown[]): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

export class FilteringRelays {
  private readonly byUrl = new Map<string, FilteringRelay>();
  /** The WebSocket constructor to inject (`WebSocketImpl`). */
  readonly Socket: new (url: string) => never;

  constructor(urls: readonly string[] = []) {
    for (const url of urls) this.at(url);
    const relays = this;
    this.Socket = class extends RelaySocket {
      constructor(url: string) {
        super(relays.at(url), url);
      }
    } as unknown as new (url: string) => never;
  }

  /** The relay at `url`, created on first use. A trailing slash names the same relay. */
  at(url: string): FilteringRelay {
    const key = url.replace(/\/+$/, '');
    let relay = this.byUrl.get(key);
    if (!relay) {
      relay = new FilteringRelay(key);
      this.byUrl.set(key, relay);
    }
    return relay;
  }

  all(): FilteringRelay[] {
    return [...this.byUrl.values()];
  }
}

/** Let queued microtasks (socket open, REQ, answer) run. */
export async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}
