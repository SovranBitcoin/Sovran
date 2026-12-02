import { describe, it, expect } from 'vitest';
import { buildVertexRequest } from '../src/facade/vertex-request';

const target = 'a'.repeat(64);

describe('Vertex request', () => {
  it.each([
    ['profile', 5312],
    ['search', 5315],
    ['recommend', 5313],
  ] as const)(
    '%s has bounded global-only parameters and no content',
    (kind, eventKind) => {
      const before = Math.floor(Date.now() / 1000);
      const event = buildVertexRequest({
        kind,
        target,
        query: 'alice',
        limit: 7,
      })!;
      expect(event.kind).toBe(eventKind);
      expect(event.content).toBe('');
      expect(event.created_at).toBeGreaterThanOrEqual(before);
      expect(event.tags).toEqual([
        ...(kind === 'profile'
          ? [['param', 'target', target]]
          : kind === 'search'
            ? [['param', 'search', 'alice']]
            : []),
        ['param', 'sort', 'globalPagerank'],
        ['param', 'limit', '7'],
      ]);
      expect(JSON.stringify(event)).not.toContain('personalized');
    },
  );

  it.each([
    ['a profile with no target', { kind: 'profile' } as const],
    ['a profile with a blank target', { kind: 'profile', target: '' } as const],
    ['a search with no query', { kind: 'search' } as const],
    ['a search with a blank query', { kind: 'search', query: '   ' } as const],
  ])('is not built for %s', (_what, input) => {
    expect(buildVertexRequest(input)).toBeNull();
  });
});
