import {
  changeMute,
  isNewerMuteList,
  mutedValues,
  reconcileBlockedPeople,
  reportTags,
  shouldCensorDm,
  type MuteList,
} from '../shared/lib/nostr/moderationHelpers';
import {
  asNostrPubkeyHex,
  NostrEventIdSchema,
  type NostrPubkeyHex,
} from '../shared/lib/protocolIds';

const person = asNostrPubkeyHex('a'.repeat(64));
const other = 'b'.repeat(64);
const post = NostrEventIdSchema.parse('c'.repeat(64));
const list = (tags: string[][] = [], privateTags: string[][] = []): MuteList => ({
  id: 'd'.repeat(64),
  createdAt: 10,
  tags,
  privateTags,
});

describe('Nostr moderation contracts', () => {
  it('adds new people privately without altering unfamiliar tags or exposing existing private entries', () => {
    const original = list(
      [
        ['t', 'topic'],
        ['client', 'another'],
      ],
      [
        ['word', 'phrase'],
        ['p', other, 'relay'],
      ]
    );
    const changed = changeMute(original, person, true);
    expect(changed.tags).toEqual(original.tags);
    expect(changed.privateTags).toEqual([
      ['word', 'phrase'],
      ['p', other, 'relay'],
      ['p', person],
    ]);
    expect(original.privateTags).toHaveLength(2);
  });
  it('unblocks duplicate public and private entries while preserving other list contents', () => {
    const changed = changeMute(
      list(
        [
          ['p', person, 'relay'],
          ['e', post],
        ],
        [
          ['p', person],
          ['p', other],
        ]
      ),
      person,
      false
    );
    expect(changed.tags).toEqual([['e', post]]);
    expect(changed.privateTags).toEqual([['p', other]]);
  });
  it('does not move an already public block into a duplicate private entry', () => {
    const original = list([['p', person]]);
    expect(changeMute(original, person, true)).toBe(original);
  });
  it('selects newest replaceable events and the lowest ID when timestamps tie', () => {
    expect(isNewerMuteList({ ...list(), createdAt: 9 }, list())).toBe(false);
    expect(isNewerMuteList({ ...list(), createdAt: 11 }, list())).toBe(true);
    expect(isNewerMuteList({ ...list(), id: person }, list())).toBe(true);
    expect(isNewerMuteList(list(), list())).toBe(false);
  });
  it('restores both public and encrypted imported-account blocks, ignoring malformed tags', () => {
    expect(
      mutedValues(
        list(
          [
            ['p', person],
            ['p', 'bad'],
          ],
          [
            ['p', other],
            ['p', person],
          ]
        ),
        'p'
      )
    ).toEqual([person, other]);
  });
  it('applies remote unblocks while preserving unsynchronized local decisions', () => {
    const previous = list([['p', person]]);
    expect(reconcileBlockedPeople([person, other], previous, list(), {})).toEqual([other]);
    expect(reconcileBlockedPeople([person], previous, list(), { [person]: true })).toEqual([
      person,
    ]);
    expect(reconcileBlockedPeople([], null, previous, { [person]: false })).toEqual([]);
  });
  it('caps an oversized update, keeping everyone blocked now before anyone new', () => {
    const previous = [person];
    expect(reconcileBlockedPeople(previous, null, list([['p', other]]), {}, 1)).toEqual([person]);
    expect(reconcileBlockedPeople([], null, list([['p', other]]), { [person]: true }, 1)).toEqual([
      person,
    ]);
    expect(previous).toEqual([person]);
  });
  it('reports private-message senders without including a private event ID or message', () => {
    expect(reportTags(person, 'spam')).toEqual([['p', person, 'spam']]);
    expect(reportTags(person, 'illegal', post)).toEqual([
      ['p', person, 'illegal'],
      ['e', post, 'illegal'],
    ]);
    expect(() => reportTags('not-a-key' as NostrPubkeyHex, 'spam')).toThrow();
  });
});

describe('optional DM word filter', () => {
  it('is inactive when disabled and ignores an empty dictionary', () => {
    expect(shouldCensorDm('a bad message', false, ['bad'])).toBe(false);
    expect(shouldCensorDm('anything', true, [])).toBe(false);
  });

  it('matches a saved word whatever its case or Unicode form', () => {
    expect(shouldCensorDm('buy spam now', true, ['Spam'])).toBe(true);
    expect(shouldCensorDm('ＳＰＡＭ here', true, ['spam'])).toBe(true);
    expect(shouldCensorDm('spam here', true, ['ＳＰＡＭ'])).toBe(true);
  });
});
