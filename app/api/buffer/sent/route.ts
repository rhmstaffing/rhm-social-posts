const DEFAULT_API_URL = 'https://api.buffer.com'
const DEFAULT_ORG_ID = '68011a9b4c648029e65ccd83'
const CACHE_MS = 60_000
const MAX_POSTS = 200
const MAX_PAGES = 6

const QUERY = `query Sent($org: OrganizationId!, $after: String) {
  posts(first: 50, after: $after, input: { organizationId: $org, filter: { status: [sent] }, sort: [{ field: dueAt, direction: desc }] }) {
    edges { node { id status text dueAt sentAt channelId channelService assets { thumbnail source ... on ImageAsset { image { altText width height } } } } }
    pageInfo { hasNextPage endCursor }
  }
}`

type BufferAsset = {
  thumbnail?: string | null
  source?: string | null
  image?: { altText?: string | null; width?: number | null; height?: number | null } | null
}

type BufferNode = {
  id: string
  status: string
  text: string | null
  dueAt: string | null
  sentAt: string | null
  channelId: string
  channelService: string
  assets: BufferAsset[] | null
}

type SentPost = {
  id: string
  text: string
  dueAt: string | null
  sentAt: string | null
  channelId: string
  channelService: string
  assetCount: number
  asset: {
    thumbnail: string | null
    source: string | null
    altText: string
    width: number | null
    height: number | null
  } | null
}

type Payload = { posts: SentPost[]; fetchedAt: string }

let cache: { at: number; payload: Payload } | null = null
let inflight: Promise<Payload> | null = null

class ConfigError extends Error {}

function toPost(node: BufferNode): SentPost {
  const assets = node.assets ?? []
  const first = assets[0]
  return {
    id: node.id,
    text: node.text ?? '',
    dueAt: node.dueAt,
    sentAt: node.sentAt,
    channelId: node.channelId,
    channelService: node.channelService,
    assetCount: assets.length,
    asset: first
      ? {
          thumbnail: first.thumbnail ?? first.source ?? null,
          source: first.source ?? first.thumbnail ?? null,
          altText: first.image?.altText ?? '',
          width: first.image?.width ?? null,
          height: first.image?.height ?? null,
        }
      : null,
  }
}

async function loadFromBuffer(): Promise<Payload> {
  const key = process.env.BUFFER_API_KEY
  if (!key) throw new ConfigError('BUFFER_API_KEY is not set')

  const url = process.env.BUFFER_API_URL || DEFAULT_API_URL
  const org = process.env.BUFFER_ORG_ID || DEFAULT_ORG_ID

  const nodes: BufferNode[] = []
  let after: string | null = null

  for (let page = 0; page < MAX_PAGES && nodes.length < MAX_POSTS; page++) {
    const res: Response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: QUERY, variables: { org, after } }),
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    })

    if (!res.ok) throw new Error(`Buffer responded with HTTP ${res.status}`)

    const json = await res.json()
    if (json.errors?.length) {
      throw new Error(`Buffer GraphQL error: ${json.errors[0]?.message ?? 'unknown'}`)
    }

    const connection = json.data?.posts
    if (!connection) throw new Error('Buffer returned no posts data')

    for (const edge of connection.edges ?? []) {
      if (edge?.node) nodes.push(edge.node as BufferNode)
    }

    if (!connection.pageInfo?.hasNextPage || !connection.pageInfo?.endCursor) break
    after = connection.pageInfo.endCursor
  }

  const time = (p: SentPost) => Date.parse(p.sentAt ?? p.dueAt ?? '') || 0
  const posts = nodes
    .slice(0, MAX_POSTS)
    .map(toPost)
    .sort((a, b) => time(b) - time(a))

  return { posts, fetchedAt: new Date().toISOString() }
}

async function getPayload(): Promise<Payload> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.payload
  if (inflight) return inflight

  inflight = loadFromBuffer()
    .then((payload) => {
      cache = { at: Date.now(), payload }
      return payload
    })
    .finally(() => {
      inflight = null
    })

  return inflight
}

export async function GET() {
  try {
    const payload = await getPayload()
    return Response.json(payload, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    const missingKey = error instanceof ConfigError
    console.error('[buffer/sent]', error instanceof Error ? error.message : error)
    return Response.json(
      { error: missingKey ? 'missing_key' : 'upstream_error' },
      { status: missingKey ? 500 : 502, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}
