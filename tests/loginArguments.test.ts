import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isLoginCommand,
  isOAuthCommand,
  parseLoginArguments,
  LOGIN_OPTIONS,
} from '../src/loginArguments.js'

test('login reads the callback port only as a number', () => {
  assert.equal(
    parseLoginArguments(['--oauthCallbackPort', '08765']).oauthCallbackPort,
    8765,
  )
  assert.ok(LOGIN_OPTIONS.number.includes('oauthCallbackPort'))
  assert.ok(!LOGIN_OPTIONS.string.includes('oauthCallbackPort'))
})

test('after oauth, login or logout is the command only first, and with nothing after it the command does not take', () => {
  const command = [
    ['login', 'remote'],
    ['login', 'myname', '--config', 'c.json'],
    ['login', 'https://r.example/mcp', '--config', 'f.json'],
    ['login', 'x', '--config', 'f'],
    ['login', 'x', '--oauthLoginMethod', 'paste'],
    ['login', 'x', '--oauth-login-method=device'],
    ['logout', '--prune', '--config', 'f'],
    ['login', '-h'],
    ['login', '--help'],
    ['logout', '-h'],
    ['logout', '--prune', '--config=f'],
    // One user's logins, of a server or of every one.
    ['logout', 'x', '--user', 'https://idp.example', 'alice'],
    ['logout', '--all', '--user', 'https://idp.example', 'alice'],
    ['logout', '--all'],
    // A URL's login takes the gateway's --oauth flags, numbers too.
    ['login', 'https://r.example/mcp', '--oauthCallbackPort', '8765'],
    ['login', 'https://r.example/mcp', '--oauthClientId', 'gw', '--oauth'],
    // Taken by the command, which says what is wrong with it.
    ['logout', 'x', '--oauthLoginMethod', 'paste'],
    ['login', 'x', '--prune'],
    ['logout', '--prune'],
  ]
  const gateway = [
    [],
    // Nothing named: as it ran before there was a login command.
    ['login'],
    ['logout'],
    ['login', '--config', 'c.json'],
    ['login', '--config=c.json'],
    ['logout', '--config', 'c.json'],
    ['login', '--oauthLoginMethod', 'paste'],
    // Not login's: unknown options, so the gateway's command line.
    ['login', 'x', '--noBrowser'],
    ['login', 'x', '--deviceCode'],
    ['login', 'x', '--oauthTokenUrl', 'https://as.example/token'],
    // An old name of the directory, unknown as any other.
    ['login', 'x', '--tokenDir', 'd'],
    ['logout', '--prune', '--config', 'f', '--token-dir=d'],
    // Not flags: SUPERGATEWAY_OAUTH_DIR or the file's "oauthDir" says
    // where logins are kept, and --user names a user.
    ['login', 'x', '--oauthDir', 'd'],
    ['login', 'x', '--oauth-dir=d'],
    ['logout', '--prune', '--config', 'f', '--oauthDir', 'd'],
    ['logout', '--all', '--principal', 'user:00'],
    ['logout', 'x', '--principal=user:00', '--config', 'f'],
    ['login', 'https://r.example/mcp', '--oauthResource', 'false'],
    // --prune is logout's; so is --all.
    ['login', '--prune', '--config', 'c.json'],
    ['login', '--all', '--user', 'https://idp.example', 'alice'],
    ['--stdio', 'node x.js', 'login'],
    ['remote', 'login'],
    ['Login', 'x'],
    // An option only the gateway takes, however spelled.
    ['login', '--stdio', 'node x.js'],
    ['logout', '--sse', 'https://r.example/sse'],
    ['login', '--config', 'f', '--port', '0'],
    ['login', 'x', '--config', 'f', '-p', '0'],
    ['login', 'x', '--outputTransport', 'sse'],
    ['login', 'x', '--printConfig'],
    ['login', 'x', '--browser'],
    // More than one name, whatever else is given.
    ['login', 'a', 'b'],
    ['login', 'a', '--', 'b'],
    ['login', 'a', 'b', '-h'],
    ['logout', 'a', 'b', '--prune'],
    ['logout', 'a', 'b', '--all'],
    // An option negated is not one the command takes.
    ['logout', 'x', '--no-prune'],
    ['login', 'x', '--no-oauth'],
  ]
  for (const args of command)
    assert.equal(isLoginCommand(args), true, args.join(' '))
  for (const args of gateway)
    assert.equal(isLoginCommand(args), false, args.join(' '))
})

test('oauth first is the command: login or logout as they take it, or nothing but words, or -h; anything else is the gateway’s command line', () => {
  const command = [
    ['oauth', 'login', 'remote'],
    ['oauth', 'logout', '--prune', '--config', 'f'],
    ['oauth', 'login', '-h'],
    // Only words: the gateway's command line could only fail (no server).
    ['oauth'],
    ['oauth', 'status'],
    ['oauth', 'login'],
    ['oauth', 'login', 'a', 'b'],
    ['oauth', 'Login', 'x'],
    // Asking how to use it.
    ['oauth', '-h'],
    ['oauth', '--help'],
  ]
  const gateway = [
    [],
    // Without oauth, as 4.4.0 ran them: the words stray arguments.
    ['login'],
    ['login', 'remote'],
    ['logout', 'remote', '--config', 'f'],
    ['logout', '--prune', '--config', 'f'],
    ['login', '-h'],
    ['OAuth', 'login', 'x'],
    ['--stdio', 'node x.js', 'oauth', 'login', 'x'],
    ['remote', 'oauth', 'login'],
    // An option login does not take, or nothing named with one.
    ['oauth', 'login', 'x', '--port', '0'],
    ['oauth', 'login', 'x', '--tokenDir', 'd'],
    ['oauth', 'login', 'x', '--oauthDir', 'd'],
    ['oauth', 'logout', 'x', '--principal', 'user:00'],
    ['oauth', 'login', '--config', 'f'],
    ['oauth', 'status', '--config', 'f'],
    ['oauth', '--stdio', 'node x.js'],
    ['oauth', '-h', 'login'],
    ['oauth', '-h', '--port', '0'],
    ['oauth', '--version'],
  ]
  for (const args of command)
    assert.equal(isOAuthCommand(args), true, args.join(' '))
  for (const args of gateway)
    assert.equal(isOAuthCommand(args), false, args.join(' '))
})
