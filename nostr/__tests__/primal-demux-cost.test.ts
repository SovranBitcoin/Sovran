import { describe, expect, it } from 'vitest';

import { demuxPrimalSocialGraph } from '../src/facade/primal/demux';

const hex = (n: number) => n.toString(16).padStart(64, '0');
const ME = hex(1);

describe('demuxPrimalSocialGraph', () => {
  it('reads follows from the kind-3 and names from the bundled kind-0s', () => {
    const graph = demuxPrimalSocialGraph(
      [
        { id: hex(100), pubkey: ME, kind: 3, created_at: 5, content: '', tags: [['p', hex(2)], ['p', hex(3)]] },
        { id: hex(101), pubkey: hex(2), kind: 0, created_at: 4, content: '{"name":"bob","picture":"p.png"}', tags: [] },
        { id: hex(102), pubkey: hex(3), kind: 0, created_at: 4, content: '{"display_name":"Cy"}', tags: [] },
      ],
      ME,
    );
    expect(graph.follows).toEqual([hex(2), hex(3)]);
    expect(graph.contactsUpdatedAt).toBe(5);
    expect(graph.profiles).toEqual({
      [hex(2)]: { name: 'bob', picture: 'p.png' },
      [hex(3)]: { name: 'Cy' },
    });
  });

  it('does not coerce the bundled kind-0s as list events', () => {
    let tagReads = 0;
    const profiles = Array.from({ length: 50 }, (_, i) => {
      const event = { id: hex(1000 + i), pubkey: hex(10 + i), kind: 0, created_at: 4, content: '{"name":"n"}' };
      return Object.defineProperty(event, 'tags', {
        get() {
          tagReads += 1;
          return [];
        },
      });
    });
    demuxPrimalSocialGraph(
      [{ id: hex(100), pubkey: ME, kind: 3, created_at: 5, content: '', tags: [] }, ...profiles],
      ME,
    );
    expect(tagReads).toBe(0);
  });
});
