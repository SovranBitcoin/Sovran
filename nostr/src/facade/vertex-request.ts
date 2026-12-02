export type VertexRequestInput = {
  kind: 'profile' | 'search' | 'recommend';
  target?: string;
  query?: string;
  sort?: 'globalPagerank';
  limit?: number;
};
export type UnsignedVertexRequest = {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
};
export type SignedVertexRequest = UnsignedVertexRequest & {
  id: string;
  pubkey: string;
  sig: string;
};

/**
 * Only the one-credit global ranking is available to app callers. A profile
 * with no target or a search with no query is not a request: null.
 */
export function buildVertexRequest(
  input: VertexRequestInput,
): UnsignedVertexRequest | null {
  const tags: string[][] = [];
  if (input.kind === 'profile') {
    if (!input.target?.trim()) return null;
    tags.push(['param', 'target', input.target]);
  }
  if (input.kind === 'search') {
    if (!input.query?.trim()) return null;
    tags.push(['param', 'search', input.query]);
  }
  tags.push(['param', 'sort', 'globalPagerank']);
  tags.push(['param', 'limit', String(input.limit ?? 10)]);
  return {
    kind: { profile: 5312, search: 5315, recommend: 5313 }[input.kind],
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: '',
  };
}
