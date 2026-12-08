// An authorization server, and the metadata of the resource it guards, for
// the OAuth tests: in this process, on a random loopback port. Each test
// starts its own and sets the quirks it needs; every request is recorded,
// so a test can say what was sent where.
import { createHash, randomBytes } from 'node:crypto'
import {
  type CryptoKey,
  type JWK,
  type JWTPayload,
  exportJWK,
  generateKeyPair,
  SignJWT,
} from 'jose'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { createLocalJWKSet, jwtVerify, type JWK } from 'jose'

export interface OAuthServerOptions {
  /** The issuer's path: '' (the root) or e.g. '/tenant-a'. */
  issuerPath?: string
  /** The issuer spelled with a trailing slash, as Auth0's is. */
  issuerSlash?: boolean
  /** Where the resource's metadata (RFC 9728) is served, if anywhere. */
  prm?: 'path' | 'root' | 'none' | 'html'
  /** Which metadata document the issuer serves. */
  metadata?: 'oauth' | 'oidc' | 'oidc-appended' | 'none'
  /** Changes made to the authorization server's metadata. */
  metadataChange?: (metadata: Record<string, unknown>) => unknown
  /** Changes made to the resource's metadata. */
  prmChange?: (prm: Record<string, unknown>) => unknown
  /** Whether clients may register themselves (RFC 7591). */
  registration?: boolean
  /** Changes made to a registration's answer (status 201 unless changed). */
  registrationChange?: (
    answer: Record<string, unknown>,
  ) => { status?: number; body: unknown } | undefined
  /** Clients registered in advance: id → secret ('' for a public client). */
  clients?: Record<string, string>
  /**
   * Takes clients named by a metadata document (CIMD): an https client_id
   * it has not seen is fetched with this (the document's body, as JSON),
   * and taken, as a public client, if it names itself and the redirect.
   */
  clientDocuments?: (url: string) => Promise<unknown>
  /**
   * Clients registered in advance with a public key, which authenticate
   * with `private_key_jwt` (RFC 7523): id → their public JWK.
   */
  keyClients?: Record<string, JWK>
  /** The audience assertions must name: the issuer unless set. */
  assertionAudience?: string
  /** Whether each refresh hands out a new refresh token. */
  rotate?: boolean
  /** Whether a refresh token used twice revokes the whole grant. */
  reuseRevokes?: boolean
  /** Access token lifetime in seconds; `expires_in` as sent, if set. */
  expiresIn?: unknown
  /** Refresh token lifetime in seconds, sent if set (as GitHub does). */
  refreshExpiresIn?: number
  /** Answers the token endpoint gives before answering properly. */
  tokenFailures?: Array<{
    status?: number
    body?: unknown
    type?: string
    /** Never answers (the refresh may or may not have been acted on). */
    hang?: boolean
  }>
  /** Answers with errors as HTTP 200, and forms not JSON (as GitHub does). */
  github?: boolean
  /** Sends `iss` back to the client with the code (RFC 9207). */
  iss?: boolean
  /** The user turns the request down. */
  deny?: boolean
  /** The request is answered with this error instead of a code. */
  authorizeError?: string
  /** Scopes the server lists. */
  scopes?: string[]
  /** How long a device code lasts, in seconds (600 unless set). */
  deviceExpiresIn?: number
  /** How long a device login waits between polls, in seconds (1 unless set). */
  deviceInterval?: number
  /** Leaves `verification_uri_complete` out of a device login (as GitHub does). */
  deviceWithoutComplete?: boolean
  /**
   * Gives each device login a user code of its own, as servers do
   * (ABCD-EFGH, then ABCD-EFG2, ...); else every one is ABCD-EFGH.
   */
  deviceUserCodes?: 'each'
  /** Paths answered with a status of their own (a 503, say), as they are. */
  failing?: Record<string, number>
  /** Paths that redirect to another site (never followed there). */
  awayFrom?: string[]
  /**
   * Issues access tokens as signed JWTs, for a resource that checks them
   * itself, and serves their keys at `/jwks` (named `jwks_uri` in the
   * metadata). `aud` is the `resource` the client asked for, else
   * `audience`, else this server's own resource.
   */
  jwt?: { audience?: string; subject?: string }
  /**
   * Changes made to an ID token's claims before it is signed. One is sent
   * (OpenID Connect) with the tokens of a code asked for with the `openid`
   * scope, when the server has keys (`jwt`).
   */
  idTokenChange?: (claims: Record<string, unknown>) => void
  /** Answers `/jwks` gives before answering properly (as tokenFailures). */
  jwksFailures?: Array<{ status?: number; body?: unknown; hang?: boolean }>
  /**
   * Holds the answer to a request for a path until what it gives settles
   * (read each time): an answer that takes as long as the test says.
   */
  hold?: (path: string) => Promise<unknown> | undefined
}

/** A signing key the server has: its id, and both halves. */
export interface SigningKey {
  kid: string
  privateKey: CryptoKey
  publicJwk: JWK
}

export interface Recorded {
  method: string
  path: string
  /** The query, without its `?`. */
  query: string
  headers: IncomingMessage['headers']
  body: string
}

interface Code {
  clientId: string
  redirectUri: string
  challenge: string
  scope: string
  resource?: string
  /** Who was signed in when it was issued. */
  subject: string
  nonce?: string
}

interface Refresh {
  clientId: string
  scope: string
  family: string
  used: boolean
  subject: string
}

/** An assertion a client sent, as the server read it. */
export interface Assertion {
  header: Record<string, unknown>
  claims: Record<string, unknown>
}

export interface OAuthServer {
  /** The server's origin, e.g. http://127.0.0.1:1234. */
  origin: string
  issuer: string
  /** The protected resource, whose metadata names the issuer. */
  resource: string
  requests: Recorded[]
  /** How many times each grant type reached the token endpoint. */
  grants: Record<string, number>
  /** Access tokens the server considers valid. */
  valid: Set<string>
  /**
   * Who the browser is signed in as here (`sub`): what the authorization
   * endpoint approves as. `jwt.subject`, or `user-1`, unless a test changes
   * it.
   */
  signedIn: string
  /** Who each access token issued is for. */
  subjects: Map<string, string>
  /** Grant families revoked for reuse. */
  revoked: Set<string>
  /** Tokens revoked at the revocation endpoint, with their hint. */
  revocations: Array<{ token: string; hint: string | null; client?: string }>
  /** The client assertions taken, in order. */
  assertions: Assertion[]
  /** The client metadata documents fetched, in order. */
  documents: string[]
  options: OAuthServerOptions
  /** The user approves every device code waiting. */
  approveDevices(): void
  /** Its signing keys, the current one last; all of them served at /jwks. */
  keys: SigningKey[]
  /** How many times `/jwks` was asked for. */
  jwksFetches: number
  /**
   * A new key, made current. Unless `keepOld`, the old ones are no longer
   * served (tokens signed with them stop checking out).
   */
  rotateKeys(keepOld?: boolean): Promise<SigningKey>
  /**
   * Signs `claims` as an ES256 JWT with the current key (or `key`), with
   * another `kid` or `typ` if a test needs one.
   */
  sign(
    claims: JWTPayload,
    header?: { kid?: string; typ?: string; key?: SigningKey },
  ): Promise<string>
  /**
   * An access token as the token endpoint would issue it, with `changes`
   * made to its claims (a claim set `undefined` is left out).
   */
  mint(changes?: Record<string, unknown>): Promise<string>
  close(): Promise<void>
}

/** A new ES256 key, with an id. */
export async function signingKey(): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair('ES256', {
    extractable: true,
  })
  const kid = `k-${randomBytes(6).toString('hex')}`
  return {
    kid,
    privateKey,
    publicJwk: {
      ...(await exportJWK(publicKey)),
      kid,
      alg: 'ES256',
      use: 'sig',
    },
  }
}

export async function startOAuthServer(
  options: OAuthServerOptions = {},
): Promise<OAuthServer> {
  const codes = new Map<string, Code>()
  const refreshes = new Map<string, Refresh>()
  let devicesStarted = 0
  const devices = new Map<
    string,
    { clientId: string; scope: string; approved: boolean; polls: number }
  >()
  const clients = new Map<string, { secret: string; redirectUris: string[] }>(
    Object.entries(options.clients ?? {}).map(([id, secret]) => [
      id,
      { secret, redirectUris: [] },
    ]),
  )
  const state: OAuthServer = {
    origin: '',
    issuer: '',
    resource: '',
    requests: [],
    grants: {},
    valid: new Set(),
    signedIn: options.jwt?.subject ?? 'user-1',
    subjects: new Map(),
    revoked: new Set(),
    revocations: [],
    assertions: [],
    documents: [],
    options,
    approveDevices: () => devices.forEach((device) => (device.approved = true)),
    keys: [],
    jwksFetches: 0,
    rotateKeys: async (keepOld = false) => {
      const key = await signingKey()
      state.keys = keepOld ? [...state.keys, key] : [key]
      return key
    },
    sign: (claims, header = {}) => {
      const key = header.key ?? state.keys.at(-1)!
      const { kid = key.kid, typ = 'at+jwt' } = header
      return new SignJWT(claims)
        .setProtectedHeader({ alg: 'ES256', kid, typ })
        .sign(key.privateKey)
    },
    mint: (changes = {}) => {
      const now = Math.floor(Date.now() / 1000)
      const claims: Record<string, unknown> = {
        iss: state.issuer,
        sub: options.jwt?.subject ?? 'user-1',
        aud: options.jwt?.audience ?? state.resource,
        scope: 'read',
        client_id: 'client-1',
        iat: now,
        exp: now + 3600,
        jti: randomBytes(8).toString('hex'),
        ...changes,
      }
      for (const [name, value] of Object.entries(claims))
        if (value === undefined) delete claims[name]
      return state.sign(claims)
    },
    close: async () => {},
  }
  if (options.jwt) await state.rotateKeys()
  const path = options.issuerPath ?? ''

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  // An answer from the token endpoint, as this server's quirks have it.
  const tokenAnswer = (res: ServerResponse, status: number, body: object) => {
    if (options.github) {
      res.writeHead(200, {
        'content-type': 'application/x-www-form-urlencoded',
      })
      res.end(
        new URLSearchParams(
          Object.entries(body).map(([k, v]) => [k, String(v)]),
        ).toString(),
      )
    } else json(res, status, body)
  }
  // The client each token was issued to: only it may revoke it.
  const owners = new Map<string, string>()
  const tokens = async (
    clientId: string,
    scope: string,
    family: string,
    resource?: string,
    subject = state.signedIn,
  ) => {
    const accessToken = options.jwt
      ? await state.mint({
          client_id: clientId,
          scope,
          sub: subject,
          ...(resource !== undefined && { aud: resource }),
        })
      : `at-${randomBytes(8).toString('hex')}`
    state.valid.add(accessToken)
    state.subjects.set(accessToken, subject)
    owners.set(accessToken, clientId)
    const body: Record<string, unknown> = {
      access_token: accessToken,
      token_type: 'Bearer',
      scope,
    }
    if ('expiresIn' in options) {
      if (options.expiresIn !== undefined) body.expires_in = options.expiresIn
    } else body.expires_in = 3600
    if (family) {
      const refreshToken = `rt-${randomBytes(8).toString('hex')}`
      refreshes.set(refreshToken, {
        clientId,
        scope,
        family,
        used: false,
        subject,
      })
      owners.set(refreshToken, clientId)
      body.refresh_token = refreshToken
      if (options.refreshExpiresIn !== undefined)
        body.refresh_token_expires_in = options.refreshExpiresIn
    }
    return body
  }
  // The jti of every assertion taken: one used twice is refused.
  const jtis = new Set<string>()
  // The client of a private_key_jwt assertion, if its key signed it, for
  // this server, once, and not for long.
  const asserted = async (form: URLSearchParams) => {
    const assertion = form.get('client_assertion') ?? ''
    if (
      form.get('client_assertion_type') !==
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
    )
      return undefined
    const [, body] = assertion.split('.')
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString())
    const id = String(claims.sub)
    const key = options.keyClients?.[id]
    if (!key) return undefined
    try {
      const { payload, protectedHeader } = await jwtVerify(
        assertion,
        createLocalJWKSet({ keys: [key] }),
        {
          audience: options.assertionAudience ?? state.issuer,
          issuer: id,
          subject: id,
          maxTokenAge: '10 min',
          requiredClaims: ['jti', 'exp', 'iat'],
        },
      )
      if (jtis.has(String(payload.jti))) return undefined
      jtis.add(String(payload.jti))
      state.assertions.push({
        header: protectedHeader as Record<string, unknown>,
        claims: payload as Record<string, unknown>,
      })

      const named = form.get('client_id')
      return named === null || named === id ? id : undefined
    } catch {
      return undefined
    }
  }
  // The client, if it authenticated as a registered one may.
  const client = async (req: IncomingMessage, form: URLSearchParams) => {
    if (form.has('client_assertion')) return asserted(form)
    let id = form.get('client_id') ?? ''
    let secret = form.get('client_secret') ?? ''
    const basic = /^Basic (.+)$/i.exec(req.headers.authorization ?? '')
    if (basic) {
      const [user, pass] = Buffer.from(basic[1], 'base64').toString().split(':')
      id = decodeURIComponent(user)
      secret = decodeURIComponent(pass ?? '')
    }
    const known = clients.get(id)
    if (!known || known.secret !== secret) return undefined
    return id
  }

  // A client its metadata document names, if it is one.
  const fromDocument = async (id: string) => {
    if (!options.clientDocuments || !id.startsWith('https://')) return undefined
    state.documents.push(id)
    const document = (await options.clientDocuments(id)) as {
      client_id?: string
      redirect_uris?: string[]
      token_endpoint_auth_method?: string
    }
    if (
      document?.client_id !== id ||
      document.token_endpoint_auth_method !== 'none'
    )
      return undefined
    const client = { secret: '', redirectUris: document.redirect_uris ?? [] }
    clients.set(id, client)
    return client
  }

  const metadata = () => {
    const base = `${state.origin}${path}`
    const document: Record<string, unknown> = {
      issuer: state.issuer,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      revocation_endpoint: `${base}/revoke`,
      device_authorization_endpoint: `${base}/device`,
      response_types_supported: ['code'],
      grant_types_supported: [
        'authorization_code',
        'refresh_token',
        'client_credentials',
        'urn:ietf:params:oauth:grant-type:device_code',
      ],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: [
        'client_secret_basic',
        'client_secret_post',
        'none',
      ],
      authorization_response_iss_parameter_supported: Boolean(options.iss),
      scopes_supported: options.scopes ?? ['read', 'write'],
    }
    if (options.registration ?? true)
      document.registration_endpoint = `${base}/register`
    if (options.clientDocuments)
      document.client_id_metadata_document_supported = true
    if (options.jwt) document.jwks_uri = `${base}/jwks`
    return options.metadataChange?.(document) ?? document
  }
  const prm = () => {
    const document = {
      resource: state.resource,
      authorization_servers: [state.issuer],
      scopes_supported: options.scopes ?? ['read', 'write'],
    }
    return options.prmChange?.(document) ?? document
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks).toString()
    const url = new URL(req.url!, state.origin)
    state.requests.push({
      method: req.method!,
      path: url.pathname,
      query: url.search.slice(1),
      headers: req.headers,
      body,
    })
    const at = url.pathname
    await options.hold?.(at)
    const failing = options.failing?.[at]
    if (failing !== undefined) return res.writeHead(failing).end()
    if (options.awayFrom?.includes(at)) {
      res.writeHead(302, { location: 'https://elsewhere.example/login' })
      return res.end()
    }

    // The resource's metadata.
    const prmPath = '/.well-known/oauth-protected-resource'
    if (at === `${prmPath}/mcp` || at === prmPath) {
      const where = options.prm ?? 'path'
      if (where === 'html') {
        res.writeHead(200, { 'content-type': 'text/html' })
        return res.end('<html>Sign in to continue</html>')
      }
      if (
        (where === 'path' && at === `${prmPath}/mcp`) ||
        (where === 'root' && at === prmPath)
      )
        return json(res, 200, prm())
      return json(res, 404, { error: 'not_found' })
    }

    // The issuer's metadata, where its kind says it lives.
    const kind = options.metadata ?? 'oauth'
    const wellKnown: Record<string, string> = {
      oauth: `/.well-known/oauth-authorization-server${path}`,
      oidc: `/.well-known/openid-configuration${path}`,
      'oidc-appended': `${path}/.well-known/openid-configuration`,
    }
    if (kind !== 'none' && at === wellKnown[kind])
      return json(res, 200, metadata())
    if (at.startsWith('/.well-known/')) return json(res, 404, {})

    if (at === `${path}/jwks` && options.jwt) {
      state.jwksFetches++
      // Read each time, so a test can set failures as it goes.
      const failure = options.jwksFailures?.shift()
      if (failure?.hang) return
      if (failure)
        return json(
          res,
          failure.status ?? 500,
          'body' in failure ? failure.body : {},
        )
      return json(res, 200, { keys: state.keys.map((key) => key.publicJwk) })
    }

    if (at === `${path}/register` && req.method === 'POST') {
      if (!(options.registration ?? true)) return json(res, 404, {})
      const request = JSON.parse(body)
      const id = `dyn-${randomBytes(6).toString('hex')}`
      const secret =
        request.token_endpoint_auth_method === 'none'
          ? ''
          : randomBytes(12).toString('hex')
      clients.set(id, { secret, redirectUris: request.redirect_uris ?? [] })
      const answer = {
        ...request,
        client_id: id,
        ...(secret ? { client_secret: secret } : {}),
        client_id_issued_at: Math.floor(Date.now() / 1000),
      }
      const changed = options.registrationChange?.(answer)
      if (
        changed &&
        typeof (changed.body as { client_secret?: unknown })?.client_secret ===
          'string'
      )
        clients.set(id, {
          secret: (changed.body as { client_secret: string }).client_secret,
          redirectUris: request.redirect_uris ?? [],
        })
      return json(res, changed?.status ?? 201, changed ? changed.body : answer)
    }

    if (at === `${path}/authorize`) {
      const q = url.searchParams
      const redirect = new URL(q.get('redirect_uri') ?? '')
      const id = q.get('client_id') ?? ''
      const known = clients.get(id) ?? (await fromDocument(id))
      if (
        !known ||
        (known.redirectUris.length &&
          !known.redirectUris.includes(redirect.href))
      )
        return json(res, 400, { error: 'invalid_request' })
      const reply = new URLSearchParams()
      if (options.deny) reply.set('error', 'access_denied')
      else if (options.authorizeError)
        reply.set('error', options.authorizeError)
      else {
        const code = `code-${randomBytes(8).toString('hex')}`
        codes.set(code, {
          clientId: id,
          redirectUri: redirect.href,
          challenge: q.get('code_challenge') ?? '',
          scope: q.get('scope') ?? '',
          resource: q.get('resource') ?? undefined,
          subject: state.signedIn,
          nonce: q.get('nonce') ?? undefined,
        })
        reply.set('code', code)
      }
      reply.set('state', q.get('state') ?? '')
      if (options.iss) reply.set('iss', state.issuer)
      redirect.search = reply.toString()
      res.writeHead(302, { location: redirect.href })
      return res.end()
    }

    if (at === `${path}/device` && req.method === 'POST') {
      const form = new URLSearchParams(body)
      const id = await client(req, form)
      if (!id) return json(res, 401, { error: 'invalid_client' })
      const deviceCode = `dc-${randomBytes(8).toString('hex')}`
      const started = devicesStarted++
      const userCode =
        options.deviceUserCodes === 'each' && started > 0
          ? `ABCD-EFG${started + 1}`
          : 'ABCD-EFGH'
      devices.set(deviceCode, {
        clientId: id,
        scope: form.get('scope') ?? '',
        approved: false,
        polls: 0,
      })
      return json(res, 200, {
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: `${state.origin}${path}/activate`,
        ...(!options.deviceWithoutComplete && {
          verification_uri_complete: `${state.origin}${path}/activate?user_code=${userCode}`,
        }),
        expires_in: options.deviceExpiresIn ?? 600,
        interval: options.deviceInterval ?? 1,
      })
    }

    if (at === `${path}/revoke` && req.method === 'POST') {
      const form = new URLSearchParams(body)
      const token = form.get('token') ?? ''
      const who = await client(req, form)
      state.revocations.push({
        token,
        hint: form.get('token_type_hint'),
        client: who ?? undefined,
      })
      // RFC 7009 §2.1: the client authenticates, and may revoke only its
      // own tokens. One the server never issued is no error (§2.2).
      if (who === undefined) return json(res, 401, { error: 'invalid_client' })
      const owner = owners.get(token)
      if (owner !== undefined && owner !== who)
        return json(res, 400, { error: 'invalid_request' })
      state.valid.delete(token)
      refreshes.delete(token)
      res.writeHead(200)
      return res.end()
    }

    if (at === `${path}/token` && req.method === 'POST') {
      // Read each time, so a test can set failures as it goes.
      const failure = options.tokenFailures?.shift()
      if (failure?.hang) {
        state.grants.hung = (state.grants.hung ?? 0) + 1
        return
      }
      if (failure) {
        res.writeHead(failure.status ?? 500, {
          'content-type': failure.type ?? 'application/json',
        })
        return res.end(
          typeof failure.body === 'string'
            ? failure.body
            : JSON.stringify(failure.body ?? { error: 'server_error' }),
        )
      }
      const form = new URLSearchParams(body)
      const grant = form.get('grant_type') ?? ''
      state.grants[grant] = (state.grants[grant] ?? 0) + 1
      const id = await client(req, form)
      if (!id) return tokenAnswer(res, 401, { error: 'invalid_client' })

      if (grant === 'authorization_code') {
        const code = codes.get(form.get('code') ?? '')
        codes.delete(form.get('code') ?? '')
        const verifier = form.get('code_verifier') ?? ''
        const challenge = createHash('sha256')
          .update(verifier)
          .digest('base64url')
        if (
          !code ||
          code.clientId !== id ||
          code.redirectUri !== form.get('redirect_uri') ||
          code.challenge !== challenge
        )
          return tokenAnswer(res, 400, { error: 'invalid_grant' })
        const answer = await tokens(
          id,
          code.scope,
          randomBytes(4).toString('hex'),
          form.get('resource') ?? code.resource,
          code.subject,
        )
        // OpenID Connect: who signed in, for the client that asked.
        if (code.scope.split(' ').includes('openid') && state.keys.length) {
          const now = Math.floor(Date.now() / 1000)
          const claims: Record<string, unknown> = {
            iss: state.issuer,
            sub: code.subject,
            aud: id,
            iat: now,
            exp: now + 300,
            ...(code.nonce !== undefined && { nonce: code.nonce }),
          }
          options.idTokenChange?.(claims)
          answer.id_token = await state.sign(claims, { typ: 'JWT' })
        }
        return tokenAnswer(res, 200, answer)
      }

      if (grant === 'refresh_token') {
        const token = form.get('refresh_token') ?? ''
        const known = refreshes.get(token)
        if (!known || known.clientId !== id || state.revoked.has(known.family))
          return tokenAnswer(res, 400, { error: 'invalid_grant' })
        if (known.used && options.reuseRevokes) {
          state.revoked.add(known.family)
          return tokenAnswer(res, 400, { error: 'invalid_grant' })
        }
        if (options.rotate ?? true) known.used = true
        const answer = await tokens(
          id,
          known.scope,
          known.family,
          form.get('resource') ?? undefined,
          known.subject,
        )
        if (!(options.rotate ?? true)) {
          refreshes.delete(String(answer.refresh_token))
          delete answer.refresh_token
        }
        return tokenAnswer(res, 200, answer)
      }

      if (grant === 'client_credentials')
        return tokenAnswer(
          res,
          200,
          await tokens(
            id,
            form.get('scope') ?? '',
            '',
            form.get('resource') ?? undefined,
          ),
        )

      if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
        const device = devices.get(form.get('device_code') ?? '')
        if (!device || device.clientId !== id)
          return tokenAnswer(res, 400, { error: 'invalid_grant' })
        device.polls++
        if (!device.approved)
          return tokenAnswer(res, 400, { error: 'authorization_pending' })
        devices.delete(form.get('device_code') ?? '')
        return tokenAnswer(
          res,
          200,
          await tokens(id, device.scope, randomBytes(4).toString('hex')),
        )
      }
      return tokenAnswer(res, 400, { error: 'unsupported_grant_type' })
    }

    json(res, 404, { error: 'not_found' })
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      res.writeHead(500)
      res.end(String(error))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  state.origin = `http://127.0.0.1:${port}`
  state.issuer = `${state.origin}${path}${options.issuerSlash ? '/' : ''}`
  state.resource = `${state.origin}/mcp`
  state.close = () =>
    new Promise((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  return state
}
