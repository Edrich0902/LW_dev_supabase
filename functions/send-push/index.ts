// Supabase Edge Function: send-push
// Dispatches FCM HTTP v1 notifications for announcements, group posts, and pastoral blog.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1'

type PushEvent =
  | 'announcement_sent'
  | 'group_post_created'
  | 'pastoral_blog_published'

interface PushRequestBody {
  event: PushEvent
  entity_id: string
}

interface ServiceAccount {
  client_email: string
  private_key: string
  project_id?: string
  token_uri?: string
}

const BODY_MAX = 120
const FCM_CONCURRENCY = 25

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-push-secret',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const secret = Deno.env.get('PUSH_WEBHOOK_SECRET') ?? ''
    const provided =
      req.headers.get('x-push-secret') ??
      req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') ??
      ''

    if (!secret || provided !== secret) {
      return json({ error: 'Unauthorized' }, 401)
    }

    if (req.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405)
    }

    const body = (await req.json()) as PushRequestBody
    if (!body?.event || !body?.entity_id) {
      return json({ error: 'event and entity_id are required' }, 400)
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
    if (!supabaseUrl || !serviceRoleKey) {
      return json({ error: 'Supabase env missing' }, 500)
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })

    const message = await buildMessage(supabase, body.event, body.entity_id)
    if (!message) {
      return json({ ok: true, sent: 0, reason: 'nothing_to_send' })
    }

    let tokens: Array<{ id: string; fcm_token: string; user_id: string }> = []

    if (message.broadcastAll) {
      const { data: allTokens, error: allErr } = await supabase
        .from('user_device_tokens')
        .select('id, fcm_token, user_id')
      if (allErr) {
        console.error('all token query failed', allErr)
        return json({ error: allErr.message }, 500)
      }
      tokens = (allTokens ?? []) as typeof tokens
    } else if (message.userIds.length > 0) {
      const { data: tokenRows, error: tokenError } = await supabase
        .from('user_device_tokens')
        .select('id, fcm_token, user_id')
        .in('user_id', message.userIds)
      if (tokenError) {
        console.error('token query failed', tokenError)
        return json({ error: tokenError.message }, 500)
      }
      tokens = (tokenRows ?? []) as typeof tokens
    }

    if (message.excludeUserId) {
      tokens = tokens.filter((t) => t.user_id !== message.excludeUserId)
    }

    if (tokens.length === 0) {
      return json({ ok: true, sent: 0, reason: 'no_tokens' })
    }

    const accessToken = await getGoogleAccessToken()
    const projectId =
      Deno.env.get('FIREBASE_PROJECT_ID') ??
      parseServiceAccount().project_id
    if (!projectId) {
      return json({ error: 'FIREBASE_PROJECT_ID missing' }, 500)
    }

    let sent = 0
    const invalidTokens: string[] = []

    for (let i = 0; i < tokens.length; i += FCM_CONCURRENCY) {
      const chunk = tokens.slice(i, i + FCM_CONCURRENCY)
      const results = await Promise.all(
        chunk.map((row) =>
          sendFcmMessage(accessToken, projectId, row.fcm_token, message.payload),
        ),
      )
      for (let j = 0; j < results.length; j++) {
        const r = results[j]
        if (r.ok) sent++
        else if (r.invalid) invalidTokens.push(chunk[j].fcm_token)
      }
    }

    if (invalidTokens.length > 0) {
      const { error: delErr } = await supabase
        .from('user_device_tokens')
        .delete()
        .in('fcm_token', invalidTokens)
      if (delErr) console.error('token cleanup failed', delErr)
    }

    return json({
      ok: true,
      event: body.event,
      entity_id: body.entity_id,
      attempted: tokens.length,
      sent,
      cleaned: invalidTokens.length,
    })
  } catch (err) {
    console.error('send-push failed', err)
    return json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      500,
    )
  }
})

type BuiltMessage = {
  broadcastAll: boolean
  userIds: string[]
  excludeUserId?: string
  payload: {
    title: string
    body: string
    data: Record<string, string>
  }
}

async function buildMessage(
  supabase: ReturnType<typeof createClient>,
  event: PushEvent,
  entityId: string,
): Promise<BuiltMessage | null> {
  if (event === 'announcement_sent') {
    const { data, error } = await supabase
      .from('announcements')
      .select('id, title, body, state')
      .eq('id', entityId)
      .maybeSingle()
    if (error || !data || data.state !== 'sent') {
      console.error('announcement load', error)
      return null
    }
    return {
      broadcastAll: true,
      userIds: [],
      payload: {
        title: String(data.title ?? 'Aankondiging'),
        body: truncatePlain(String(data.body ?? '')),
        data: {
          type: 'announcement',
          announcement_id: String(data.id),
        },
      },
    }
  }

  if (event === 'group_post_created') {
    const { data: post, error } = await supabase
      .from('group_posts')
      .select('id, group_id, author_user_id, content')
      .eq('id', entityId)
      .maybeSingle()
    if (error || !post) {
      console.error('group post load', error)
      return null
    }

    const { data: group } = await supabase
      .from('groups')
      .select('title')
      .eq('id', post.group_id)
      .maybeSingle()

    const { data: members, error: memErr } = await supabase
      .from('group_memberships')
      .select('user_id')
      .eq('group_id', post.group_id)
      .eq('status', 'active')
    if (memErr) {
      console.error('memberships load', memErr)
      return null
    }

    const userIds = (members ?? [])
      .map((m: { user_id: string }) => m.user_id)
      .filter((id: string) => id !== post.author_user_id)

    return {
      broadcastAll: false,
      userIds,
      excludeUserId: post.author_user_id,
      payload: {
        title: String(group?.title ?? 'Groep'),
        body: truncatePlain(String(post.content ?? '')),
        data: {
          type: 'group_post',
          group_id: String(post.group_id),
          post_id: String(post.id),
        },
      },
    }
  }

  if (event === 'pastoral_blog_published') {
    const { data: post, error } = await supabase
      .from('pastoral_posts')
      .select('id, title, content, is_published')
      .eq('id', entityId)
      .maybeSingle()
    if (error || !post || !post.is_published) {
      console.error('pastoral post load', error)
      return null
    }
    return {
      broadcastAll: true,
      userIds: [],
      payload: {
        title: String(post.title ?? 'Pastorale blog'),
        body: truncatePlain(String(post.content ?? '')),
        data: {
          type: 'pastoral_blog',
          post_id: String(post.id),
        },
      },
    }
  }

  return null
}

function truncatePlain(raw: string, max = BODY_MAX): string {
  const plain = toPlainText(raw).replace(/\s+/g, ' ').trim()
  if (plain.length <= max) return plain
  return `${plain.slice(0, max - 1).trimEnd()}…`
}

function toPlainText(content: string): string {
  const trimmed = content.trim()
  if (!trimmed) return ''
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && Array.isArray(parsed.ops)) {
      return parsed.ops
        .map((op: { insert?: unknown }) =>
          typeof op.insert === 'string' ? op.insert : '',
        )
        .join('')
    }
    if (Array.isArray(parsed)) {
      return parsed
        .map((op: { insert?: unknown }) =>
          typeof op.insert === 'string' ? op.insert : '',
        )
        .join('')
    }
  } catch {
    // plain text
  }
  return trimmed
}

function parseServiceAccount(): ServiceAccount {
  const raw = Deno.env.get('FIREBASE_SERVICE_ACCOUNT_KEY')
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT_KEY missing')
  return JSON.parse(raw) as ServiceAccount
}

async function getGoogleAccessToken(): Promise<string> {
  const sa = parseServiceAccount()
  const now = Math.floor(Date.now() / 1000)
  const header = { alg: 'RS256', typ: 'JWT' }
  const claim = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: sa.token_uri ?? 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }

  const jwt = await createJwt(header, claim, sa.private_key)
  const tokenRes = await fetch(
    sa.token_uri ?? 'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
    },
  )
  if (!tokenRes.ok) {
    const text = await tokenRes.text()
    throw new Error(`Google token error: ${tokenRes.status} ${text}`)
  }
  const jsonBody = await tokenRes.json()
  return jsonBody.access_token as string
}

async function createJwt(
  header: Record<string, string>,
  payload: Record<string, unknown>,
  privateKeyPem: string,
): Promise<string> {
  const enc = new TextEncoder()
  const b64 = (obj: unknown) =>
    base64UrlEncode(enc.encode(JSON.stringify(obj)))

  const unsigned = `${b64(header)}.${b64(payload)}`
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(privateKeyPem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    enc.encode(unsigned),
  )
  return `${unsigned}.${base64UrlEncode(new Uint8Array(signature))}`
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\\n/g, '\n')
    .replace(/\s+/g, '')
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

function base64UrlEncode(bytes: Uint8Array): string {
  let str = ''
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i])
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function sendFcmMessage(
  accessToken: string,
  projectId: string,
  token: string,
  payload: { title: string; body: string; data: Record<string, string> },
): Promise<{ ok: boolean; invalid?: boolean }> {
  const url =
    `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: {
        token,
        notification: {
          title: payload.title,
          body: payload.body,
        },
        data: payload.data,
        android: {
          priority: 'HIGH',
          notification: {
            channel_id: 'lwp_general',
            // Drawable resource name (no @drawable/); white silhouette of app logo
            icon: 'ic_notification',
            // Brand primary — tints the monochrome status-bar icon
            color: '#11181C',
          },
        },
        apns: {
          payload: {
            aps: {
              sound: 'default',
            },
          },
        },
      },
    }),
  })

  if (res.ok) return { ok: true }

  const text = await res.text()
  const invalid =
    res.status === 404 ||
    text.includes('UNREGISTERED') ||
    text.includes('INVALID_ARGUMENT') ||
    text.includes('registration-token-not-registered')

  if (!invalid) {
    console.error('FCM send failed', res.status, text.slice(0, 400))
  }
  return { ok: false, invalid }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}
