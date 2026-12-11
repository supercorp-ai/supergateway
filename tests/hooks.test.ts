import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import express from 'express'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { hookedMount, hookedPeer, HookedModernChild } from '../src/lib/hooks.js'
import type { ChildOwner, StartPeer } from '../src/lib/peer.js'
import type { ModernChild } from '../src/lib/upstreamModernChild.js'

// The message hook between a client and its server, on its own: what it
// passes, refuses and drops, and that nothing overtakes what came before.

type Message = Record<string, unknown>
const request = (id: number, method = 'tools/call'): Message => ({
  jsonrpc: '2.0',
  id,
  method,
})
const notification: Message = { jsonrpc: '2.0', method: 'notifications/x' }
const response: Message = { jsonrpc: '2.0', id: 'server-1', result: {} }

// A hook that refuses everything, slowly for the first message: what comes
// after must still wait its turn.
const refuseAll = () => {
  let first = true
  const seen: string[] = []
  const hook = async (direction: string, message: JSONRPCMessage) => {
    seen.push(`${direction} ${JSON.stringify(message)}`)
    if (first) {
      first = false
      await delay(30)
    }
    return { message: 'no', code: -32099 }
  }
  return { seen, hook }
}

const owner = () => {
  const delivered: Message[] = []
  const it: ChildOwner = {
    message: (message) => delivered.push(message),
    nonJson() {},
    stderr() {},
    failure() {},
    exit() {},
    output: () => undefined,
  }
  return { delivered, it }
}

test('a legacy server: requests answered for it, notifications dropped, answers to it passed, in order', async () => {
  const written: string[] = []
  let ended = false
  let given!: ChildOwner
  const start: StartPeer = (o) => {
    given = o
    return {
      write: (message) => written.push(JSON.stringify(message)),
      end: () => {
        ended = true
      },
      stop: async () => {},
      gone: false,
    }
  }
  const { seen, hook } = refuseAll()
  const client = owner()
  const peer = hookedPeer(start, hook)(client.it)
  peer.write(request(1) as JSONRPCMessage)
  peer.write(notification as JSONRPCMessage)
  peer.write(response as JSONRPCMessage)
  peer.end()
  assert.equal(ended, false, 'end waits for what was written before it')
  await delay(60)
  assert.deepEqual(client.delivered, [
    { jsonrpc: '2.0', id: 1, error: { code: -32099, message: 'no' } },
  ])
  // Only the answer to the server reached it, and after the others.
  assert.deepEqual(written, [JSON.stringify(response)])
  assert.equal(ended, true)
  assert.equal(seen.length, 3)
  // What the server says is shown, and delivered at once.
  given.message({ jsonrpc: '2.0', method: 'notifications/y' }, '{}')
  assert.equal(client.delivered.length, 2)
  assert.match(seen[3], /^toClient /)
  assert.equal(peer.gone, false)
  await peer.stop()
})

test('a 2026-07-28 server: the same, and the rest passed through', async () => {
  const sent: string[] = []
  const calls: string[] = []
  const child: ModernChild = {
    start: async () => {
      calls.push('start')
    },
    send: async (message) => {
      sent.push(JSON.stringify(message))
    },
    finish: async () => {
      calls.push('finish')
    },
    close: async () => {
      calls.push('close')
    },
    hold: () => {
      calls.push('hold')
    },
  }
  const { seen, hook } = refuseAll()
  const hooked = new HookedModernChild(child, hook)
  const delivered: Message[] = []
  const errors: Error[] = []
  let closed = false
  hooked.onmessage = (message) => delivered.push(message as Message)
  hooked.onerror = (error) => errors.push(error)
  hooked.onclose = () => {
    closed = true
  }
  await hooked.start()
  await hooked.send(request(7) as JSONRPCMessage)
  await hooked.send(notification as JSONRPCMessage)
  await hooked.send(response as JSONRPCMessage)
  assert.deepEqual(delivered, [
    { jsonrpc: '2.0', id: 7, error: { code: -32099, message: 'no' } },
  ])
  assert.deepEqual(sent, [JSON.stringify(response)])
  child.onmessage!({ jsonrpc: '2.0', id: 9, result: {} } as JSONRPCMessage)
  assert.equal(delivered.length, 2)
  assert.match(seen.at(-1)!, /^toClient /)
  child.onerror!(new Error('lost'))
  child.onclose!()
  assert.deepEqual(
    errors.map((error) => error.message),
    ['lost'],
  )
  assert.equal(closed, true)
  hooked.hold(undefined)
  await hooked.finish()
  await hooked.close()
  assert.deepEqual(calls, ['start', 'hold', 'finish', 'close'])
})

test('a 2026-07-28 server with no one listening yet: nothing is delivered, nothing throws', async () => {
  const child = {
    start: async () => {},
    send: async () => {},
    finish: async () => {},
    close: async () => {},
    hold: () => {},
  } as ModernChild
  const hooked = new HookedModernChild(child, async () => ({ message: 'no' }))
  await hooked.send(request(1) as JSONRPCMessage)
  child.onmessage!({ jsonrpc: '2.0', id: 1, result: {} } as JSONRPCMessage)
  child.onerror!(new Error('x'))
  child.onclose!()
})

test('a stopped server is sent nothing still waiting for the hook, nor ended after', async () => {
  const written: unknown[] = []
  let ended = false
  const start: StartPeer = () => ({
    write: (message) => written.push(message),
    end: () => {
      ended = true
    },
    stop: async () => {},
    gone: false,
  })
  const client = owner()
  const peer = hookedPeer(start, async () => {
    await delay(30)
    return undefined
  })(client.it)
  peer.write(request(1) as JSONRPCMessage)
  peer.end()
  await peer.stop()
  await delay(60)
  assert.deepEqual(written, [])
  assert.equal(ended, false)
  assert.deepEqual(client.delivered, [])
})

test('a 2026-07-28 server closed while the hook decides is sent nothing', async () => {
  const sent: unknown[] = []
  const child = {
    start: async () => {},
    send: async (message: unknown) => {
      sent.push(message)
    },
    finish: async () => {},
    close: async () => {},
    hold: () => {},
  } as ModernChild
  const hooked = new HookedModernChild(child, async () => {
    await delay(30)
    return undefined
  })
  const sending = hooked.send(request(1) as JSONRPCMessage)
  await hooked.close()
  await sending
  assert.deepEqual(sent, [])
})

test("a server that can't take a message fails, and the next still waits its turn", async () => {
  const failures: string[] = []
  let calls = 0
  const start: StartPeer = () => ({
    write: () => {
      calls++
      if (calls === 1) throw new Error('could not start it')
    },
    end: () => {},
    stop: async () => {},
    gone: false,
  })
  const client = owner()
  client.it.failure = (kind, error) =>
    failures.push(`${kind}: ${error.message}`)
  const peer = hookedPeer(start, async () => undefined)(client.it)
  peer.write(request(1) as JSONRPCMessage)
  peer.write(request(2) as JSONRPCMessage)
  await delay(20)
  // A failure of its process, as a failed spawn is.
  assert.deepEqual(failures, ['process: could not start it'])
  assert.equal(calls, 2)
})

test('a server stopped while the hook decides is sent nothing', async () => {
  const written: unknown[] = []
  const start: StartPeer = () => ({
    write: (message) => written.push(message),
    end: () => {},
    stop: async () => {},
    gone: false,
  })
  const peer = hookedPeer(start, async () => {
    await delay(30)
    return undefined
  })(owner().it)
  peer.write(request(1) as JSONRPCMessage)
  // The hook has started deciding.
  await delay(5)
  await peer.stop()
  await delay(50)
  assert.deepEqual(written, [])
})

test('a 2026-07-28 server: a message never overtakes one still with the hook', async () => {
  const sent: unknown[] = []
  const child = {
    start: async () => {},
    send: async (message: JSONRPCMessage) => {
      sent.push((message as Message).method)
    },
    finish: async () => {},
    close: async () => {},
    hold: () => {},
  } as unknown as ModernChild
  let first = true
  const hooked = new HookedModernChild(child, async () => {
    if (first) {
      first = false
      await delay(30)
    }
    return undefined
  })
  await Promise.all([
    hooked.send(request(1) as JSONRPCMessage),
    hooked.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1 },
    } as JSONRPCMessage),
  ])
  assert.deepEqual(sent, ['tools/call', 'notifications/cancelled'])
})

test('a 2026-07-28 server: a send that fails is the caller’s, and the next still goes', async () => {
  const sent: unknown[] = []
  const child = {
    start: async () => {},
    send: async (message: JSONRPCMessage) => {
      if ((message as Message).id === 1) throw new Error('write failed')
      sent.push((message as Message).id)
    },
    finish: async () => {},
    close: async () => {},
    hold: () => {},
  } as unknown as ModernChild
  const hooked = new HookedModernChild(child, async () => undefined)
  const [first, second] = await Promise.allSettled([
    hooked.send(request(1) as JSONRPCMessage),
    hooked.send(request(2) as JSONRPCMessage),
  ])
  assert.equal(first.status, 'rejected')
  assert.equal(second.status, 'fulfilled')
  assert.deepEqual(sent, [2])
})

test('an answer to the server with no id, an error it could not place, is never refused', async () => {
  const written: unknown[] = []
  let ended!: () => void
  const end = new Promise<void>((resolve) => (ended = resolve))
  const start: StartPeer = () => ({
    write: (message) => written.push(message),
    end: () => ended(),
    stop: async () => {},
    gone: false,
  })
  const client = owner()
  const peer = hookedPeer(start, async () => ({ message: 'no' }))(client.it)
  const unplaced = {
    jsonrpc: '2.0',
    error: { code: -32700, message: 'Parse error' },
  }
  peer.write(unplaced as JSONRPCMessage)
  // The end follows once the hook has decided on what came before it.
  peer.end()
  await end
  assert.deepEqual(written, [unplaced])
  assert.deepEqual(client.delivered, [])
})

test('stopping a server whose messages pass the hook waits until it is gone', async () => {
  let gone!: () => void
  const start: StartPeer = () => ({
    write: () => {},
    end: () => {},
    stop: () => new Promise<void>((resolve) => (gone = resolve)),
    gone: false,
  })
  const peer = hookedPeer(start, async () => undefined)(owner().it)
  let stopped = false
  const stopping = Promise.resolve(peer.stop()).then(() => {
    stopped = true
  })
  // However long the caller waits, the stop is not over before the server.
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(stopped, false)
  gone()
  await stopping
  assert.equal(stopped, true)
})

test('an accepted upgrade hands back the socket without the temporary error listener', async (t) => {
  const socket = new Socket()
  t.after(() => socket.destroy())
  const req = new IncomingMessage(socket)
  req.method = 'GET'
  req.url = '/ws'
  const before = socket.listenerCount('error')
  await new Promise<void>((resolve) => {
    const mount = hookedMount(
      {
        app: express(),
        path: '/ws',
        listening: () => {},
        close: async () => {},
        status: () => assert.fail('unexpected status'),
        upgrade: { path: '/ws', handle: () => resolve() },
      },
      {},
      [],
    )
    mount.upgrade!.handle(req, socket, Buffer.alloc(0))
  })
  assert.equal(socket.listenerCount('error'), before)
})
