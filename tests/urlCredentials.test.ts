import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clientUrl,
  parseUpstreamUrl,
  printedUrl,
  redactUrl,
} from '../src/lib/urlCredentials.js'

test('redactUrl hides the user, the password and every query value', () => {
  const url = new URL(
    'https://me:hunter2@example.com/sse?token=abc&api_key=k&page=2',
  )
  assert.equal(
    redactUrl(url),
    'https://redacted:redacted@example.com/sse?token=redacted&api_key=redacted&page=redacted',
  )
  assert.equal(url.password, 'hunter2', 'the URL itself is left alone')
  assert.equal(
    redactUrl(new URL('https://example.com/mcp')),
    'https://example.com/mcp',
    'a URL without credentials is printed as it was',
  )
})

test('redactUrl hides a query value whatever its name, and a part with no =', () => {
  // Tavily, Azure Functions and a shared access signature.
  for (const [query, shown] of [
    ['tavilyApiKey=tvly-abc', 'tavilyApiKey=redacted'],
    ['code=abc%3D%3D&clientId=default', 'code=redacted&clientId=redacted'],
    ['sv=2022&sig=abc%2Fdef', 'sv=redacted&sig=redacted'],
    ['THEKEY', 'redacted'],
    ['a=&b=c=d', 'a=redacted&b=redacted'],
  ])
    assert.equal(
      redactUrl(new URL(`https://h/mcp?${query}#top`)),
      `https://h/mcp?${shown}#top`,
      query,
    )
})

// What a client is sent of a URL is as every release wrote it.
test('clientUrl hides the user, the password and sensitive query values, as before', () => {
  const url = new URL(
    'https://me:hunter2@example.com/sse?token=abc&api_key=k&page=2',
  )
  assert.equal(
    clientUrl(url),
    'https://redacted:redacted@example.com/sse?token=redacted&api_key=redacted&page=2',
  )
  assert.equal(
    clientUrl(new URL('https://example.com/mcp?page=2')),
    'https://example.com/mcp?page=2',
  )
  // A config file's URL with a `${VAR}` in it, too.
  const written = parseUpstreamUrl(
    'https://h/k/mcp?a=1',
    new Map([['https://h/k/mcp?a=1', 'https://h/${K}/mcp?a=${A}']]),
  )
  assert.equal(clientUrl(written), 'https://h/k/mcp?a=1')
})

test('parseUpstreamUrl refuses a user or password, and names neither', () => {
  for (const url of [
    'https://me:hunter2@example.com/sse',
    'https://me@example.com/sse',
    'https://:hunter2@example.com/sse',
  ]) {
    assert.throws(
      () => parseUpstreamUrl(url),
      (error: Error) =>
        /Credentials in the upstream URL are not supported/.test(
          error.message,
        ) &&
        !error.message.includes('hunter2') &&
        !error.message.includes('me@'),
      url,
    )
  }
  assert.equal(
    parseUpstreamUrl('https://example.com/mcp?token=abc').href,
    'https://example.com/mcp?token=abc',
    'a URL without credentials is used as given, query included',
  )
})

test('printedUrl hides the whole query: values, and names that may be keys', () => {
  for (const query of ['k=abc&profile=dev&k=def', 'abc123', '&'])
    assert.equal(
      printedUrl(`https://example.com/mcp?${query}#top`),
      'https://example.com/mcp?redacted#top',
      query,
    )
})

test('printedUrl hides the user name and the password', () => {
  for (const [url, shown] of [
    ['https://me:pw@h/sse', 'https://redacted:redacted@h/sse'],
    ['https://me@h/sse', 'https://redacted@h/sse'],
    ['https://:pw@h/sse', 'https://:redacted@h/sse'],
    ['https://me:pw@h/sse?k=v', 'https://redacted:redacted@h/sse?redacted'],
  ])
    assert.equal(printedUrl(url), shown, url)
})

test('printedUrl leaves a URL with no query or credentials as it was written', () => {
  // Not `new URL(...).href`, which would add the slash and lower the case.
  for (const url of ['https://Example.com', 'http://h/sse', 'http://h/mcp#x'])
    assert.equal(printedUrl(url), url)
})

// A URL a config file wrote with a `${VAR}` in it: `written`, which became
// `url`.
const printed = (written: string, url: string) => printedUrl(url, written)
const logged = (written: string, url: string) =>
  redactUrl(parseUpstreamUrl(url, new Map([[url, written]])))

test('a URL written with ${VAR} is shown as written, its query and user still hidden', () => {
  assert.equal(
    printed('https://${HOST}/s/${KEY}/mcp', 'https://h/s/k/mcp'),
    'https://${HOST}/s/${KEY}/mcp',
  )
  assert.equal(
    printed('https://h/${KEY}/mcp?a=1&b=${B}#f', 'https://h/k/mcp?a=1&b=2#f'),
    'https://h/${KEY}/mcp?redacted#f',
  )
  assert.equal(
    logged('https://h/${KEY}/mcp?a=1&b=${B}#f', 'https://h/k/mcp?a=1&b=2#f'),
    'https://h/${KEY}/mcp?a=redacted&b=redacted#f',
  )
  assert.equal(
    printed('https://me:${P}@h/${K}', 'https://me:pw@h/k'),
    'https://redacted@h/${K}',
  )
  assert.equal(
    printed('https://${U}@h/${K}', 'https://u@h/k'),
    'https://redacted@h/${K}',
  )
  assert.equal(
    printed('https://:${P}@h/${K}', 'https://:pw@h/k'),
    'https://redacted@h/${K}',
  )
  assert.equal(printed('${MCP_URL}', 'https://h/mcp'), '${MCP_URL}')
})

test('a URL written with ${VAR} is not shown where its parts are not where the text has them', () => {
  // A variable holds the `?`, or the user name, so a part of the text that
  // looks like the path may be in the query.
  assert.equal(
    printed('https://h/mcp${Q}&k=lit', 'https://h/mcp?q=1&k=lit'),
    '<redacted>',
  )
  assert.equal(
    logged('https://h/mcp${Q}&k=lit', 'https://h/mcp?q=1&k=lit'),
    '<redacted>',
  )
  assert.equal(
    printed('https://${U}lit:pw@h/x', 'https://u:pw@h/x'),
    'https://redacted@h/x',
  )
  assert.equal(
    printed('${PREFIX}me:pw@h/x', 'https://me:pw@h/x'),
    'redacted@h/x',
  )
  // A `?` with nothing after it is no query.
  assert.equal(printed('https://h/${K}?', 'https://h/k?'), '<redacted>')
  // Only variables: nothing the file wrote is shown.
  assert.equal(printed('${MCP_URL}', 'https://h/mcp?k=v'), '${MCP_URL}')
  assert.equal(printed('${A}${env:B}', 'https://me:pw@h/mcp'), '${A}${env:B}')
  assert.equal(
    printed('${A:-https://me:pw@h}', 'https://me:pw@h'),
    '<redacted>',
    'a default is written in the file',
  )
})

test('parseUpstreamUrl leaves the URL as given, and redactUrl shows it as written', () => {
  const written = new Map([
    ['https://h/k/mcp?a=1', 'https://h/${K}/mcp?a=${A}'],
  ])
  const url = parseUpstreamUrl('https://h/k/mcp?a=1', written)
  assert.equal(url.href, 'https://h/k/mcp?a=1', 'what is sent')
  assert.equal(redactUrl(url), 'https://h/${K}/mcp?a=redacted')
  assert.equal(
    redactUrl(new URL(url.href)),
    'https://h/k/mcp?a=redacted',
    'only the URL the gateway parsed is shown as written',
  )
  assert.equal(
    redactUrl(parseUpstreamUrl('https://h/other?a=1', written)),
    'https://h/other?a=redacted',
    'a URL the file wrote without a variable is redacted as before',
  )
  // Refused for its user name, it is named as the file wrote it.
  assert.throws(
    () =>
      parseUpstreamUrl(
        'https://me:pw@h/k',
        new Map([['https://me:pw@h/k', 'https://me:${P}@h/${K}']]),
      ),
    /not supported: https:\/\/redacted@h\/\$\{K\}\. /,
  )
})
