import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  keepUserViews,
  USER_IDLE,
  USERS_KEPT,
  UserViews,
  userViews,
} from '../src/lib/userViews.js'
import { remoteFetch, remoteFor } from '../src/lib/redirects.js'
import type { RemoteServer } from '../src/lib/upstreamPeer.js'

// What the gateway keeps for each user of a server that signs in each
// user: kept while they are active, gone after USER_IDLE or past
// USERS_KEPT (least recently used first), unless a login of theirs runs.

const server = {}
const other = {}

test('a user’s view is made once, and kept while they are active', () => {
  const views = new UserViews()
  let made = 0
  const make = () => ({ made: ++made })
  const alice = views.of('alice', server, make)
  assert.equal(views.of('alice', server, make), alice)
  // Each owner has its own; each user too.
  assert.notEqual(views.of('alice', other, make), alice)
  assert.notEqual(views.of('bob', server, make), alice)
  assert.equal(made, 3)
  assert.equal(views.size, 2)
  assert.deepEqual(views.viewsOf(server), [alice, { made: 3 }])
  assert.deepEqual(views.viewsOf({}), [])
})

test('the defaults: half an hour, a thousand users', () => {
  assert.equal(USER_IDLE, 30 * 60_000)
  assert.equal(USERS_KEPT, 1000)
})

test('a user idle past the limit goes, with every view of theirs', () => {
  let now = 0
  const views = new UserViews({ idle: 1000, kept: 10 }, () => now)
  const alice = views.of('alice', server, () => ({}))
  views.of('alice', other, () => ({}))
  now = 600
  const bob = views.of('bob', server, () => ({}))
  // Not idle long enough: kept.
  now = 999
  assert.equal(
    views.of('bob', server, () => ({})),
    bob,
  )
  assert.equal(views.size, 2)
  // Idle a whole limit: gone, when anyone next asks.
  now = 1000
  views.of('bob', server, () => ({}))
  assert.equal(views.size, 1)
  assert.deepEqual(views.viewsOf(server), [bob])
  assert.deepEqual(views.viewsOf(other), [])
  // Back: new views, made again.
  const again = views.of('alice', server, () => ({}))
  assert.notEqual(again, alice)
  // Using one keeps a user: bob, asked at 999, is not idle at 1500.
  now = 1500
  views.of('carol', server, () => ({}))
  assert.equal(views.size, 3)
})

test('past the cap, the least recently used go', () => {
  let now = 0
  const views = new UserViews({ idle: 1e9, kept: 2 }, () => now++)
  const alice = views.of('alice', server, () => ({}))
  views.of('bob', server, () => ({}))
  // Alice used again: Bob is the least recent now.
  assert.equal(
    views.of('alice', server, () => ({})),
    alice,
  )
  views.of('carol', server, () => ({}))
  assert.equal(views.size, 2)
  assert.equal(views.viewsOf(server).length, 2)
  assert.equal(
    views.of('alice', server, () => ({})),
    alice,
  )
  let made = false
  views.of('bob', server, () => ((made = true), {}))
  assert.equal(made, true)
})

test('a user whose login runs here is kept, idle or not, past the cap', () => {
  let now = 0
  let running = true
  const views = new UserViews({ idle: 1000, kept: 1 }, () => now)
  const alice = views.of(
    'alice',
    server,
    () => ({}),
    () => running,
  )
  views.of('bob', server, () => ({}))
  // Over the cap by one: alice's login keeps her.
  assert.equal(views.size, 2)
  now = 5000
  views.of('bob', server, () => ({}))
  assert.equal(
    views.of('alice', server, () => ({})),
    alice,
  )
  // Once it ends, she goes like anyone.
  running = false
  views.of('bob', server, () => ({}))
  assert.equal(views.size, 1)
  assert.deepEqual(views.viewsOf(server).length, 1)
})

test('past the cap, the least recent that can go goes, past one that can’t', () => {
  let now = 0
  const views = new UserViews({ idle: 1e9, kept: 2 }, () => now++)
  views.of(
    'alice',
    server,
    () => ({}),
    () => true,
  )
  views.of('bob', server, () => ({}))
  const carol = views.of('carol', server, () => ({}))
  // Alice's login keeps her: Bob, the next least recent, goes.
  assert.equal(views.size, 2)
  assert.deepEqual(views.viewsOf(server).length, 2)
  assert.equal(
    views.of('carol', server, () => ({})),
    carol,
  )
  let made = false
  views.of('bob', server, () => ((made = true), {}))
  assert.equal(made, true)
})

test('the process’s views can be kept with other limits, then put back', () => {
  let now = 0
  const restore = keepUserViews({ idle: 10, kept: 5 }, () => now)
  const kept = userViews()
  kept.of('alice', server, () => ({}))
  now = 10
  kept.of('bob', server, () => ({}))
  assert.equal(kept.size, 1)
  restore()
  assert.notEqual(userViews(), kept)
  assert.equal(userViews().size, 0)
})

test('a remote server’s user view goes past the cap unless its login runs, whether or not it was ever used', (t) => {
  t.after(keepUserViews({ idle: 60_000, kept: 1 }))
  const logger = { info: () => {}, error: () => {} }
  const remote: RemoteServer = {
    url: new URL('https://r.example/mcp'),
    type: 'streamableHttp',
    headers: {},
    oauth: {
      settings: { tokenSharing: 'user' },
      problems: [],
      server: 'remote',
    },
  }
  const user = (name: string) => ({ id: name, issuer: 'https://i.example' })
  // Never sent anything: nothing runs for it.
  const alice = remoteFor(remote, user('alice'))
  assert.notEqual(alice, remote)
  remoteFor(remote, user('bob'))
  assert.notEqual(remoteFor(remote, user('alice')), alice)
  // Ready to send, before its first request: asked, it has no login.
  const carol = remoteFor(remote, user('carol'))
  const hers = remoteFetch(carol, logger)
  remoteFor(remote, user('dan'))
  assert.notEqual(remoteFor(remote, user('carol')), carol)
  // A login of hers running: kept past the cap; once it ends, not.
  const erin = remoteFor(remote, user('erin'))
  const its = remoteFetch(erin, logger)
  let running = true
  its.busy = () => running
  remoteFor(remote, user('frank'))
  assert.equal(remoteFor(remote, user('erin')), erin)
  running = false
  remoteFor(remote, user('frank'))
  assert.notEqual(remoteFor(remote, user('erin')), erin)
  assert.equal(hers.busy!(), false)
})
