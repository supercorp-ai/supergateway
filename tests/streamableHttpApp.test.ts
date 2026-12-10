import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import cors from 'cors'
import { streamableHttpApp } from '../src/lib/streamableHttpApp.js'

// Where both Streamable HTTP gateways read a request's body: first, as they
// always did, with nothing to check; after the check, with API keys, so a
// caller without one makes the gateway read nothing.

const KEY = 'k-streamable-app'
const BODY = '{not json'

const listening = async (t: TestContext, apiKeys: string[]) => {
  const app = streamableHttpApp(express, cors, {
    headers: {},
    corsOrigin: undefined,
    exposedHeaders: [],
    healthEndpoints: ['/healthz'],
    apiKeys,
    logger: { info: () => {}, error: () => {} },
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return (server.address() as AddressInfo).port
}

// A health check carrying a body that is no JSON: a GET, which fetch can't
// send a body with.
const healthWithBody = (port: number) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/healthz',
        method: 'GET',
        headers: {
          'content-type': 'application/json',
          'content-length': String(BODY.length),
        },
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode!, body }))
      },
    )
    req.on('error', reject)
    req.end(BODY)
  })

test('with nothing to check, a body is read before anything else answers, as it always was', async (t) => {
  const answer = await healthWithBody(await listening(t, []))
  assert.equal(answer.status, 400)
  assert.match(answer.body, /Parse error: invalid JSON/)
})

test('with API keys, a body is read only past the check: the health endpoint never reads one', async (t) => {
  assert.deepEqual(await healthWithBody(await listening(t, [KEY])), {
    status: 200,
    body: 'ok',
  })
})
