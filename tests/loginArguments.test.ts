import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isLoginCommand } from '../src/loginArguments.js'

test('login or logout is the command only first, and with nothing after it the command does not take', () => {
  const command = [
    ['login', 'remote'],
    ['login', 'myname', '--config', 'c.json'],
    ['login', 'https://r.example/mcp', '--config', 'f.json'],
    ['login', 'x', '--config', 'f'],
    ['login', 'x', '--oauthLoginMethod', 'paste', '--tokenDir', 'd'],
    ['login', 'x', '--oauth-login-method=device', '--token-dir=d'],
    ['logout', '--prune', '--config', 'f'],
    ['login', '-h'],
    ['login', '--help'],
    ['logout', '-h'],
    ['logout', '--prune', '--config=f', '--tokenDir', 'd'],
    // One user's logins, of a server or of every one.
    ['logout', 'x', '--user', 'https://idp.example', 'alice'],
    ['logout', '--all', '--user', 'https://idp.example', 'alice'],
    ['logout', '--all', '--principal', 'user:00', '--tokenDir', 'd'],
    ['logout', 'x', '--principal=user:00', '--config', 'f'],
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
    ['logout', '--config', 'c.json', '--tokenDir', 'd'],
    ['login', '--oauthLoginMethod', 'paste'],
    // Not login's: unknown options, so the gateway's command line.
    ['login', 'x', '--noBrowser'],
    ['login', 'x', '--deviceCode'],
    ['login', 'x', '--oauthTokenUrl', 'https://as.example/token'],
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
    // More than one name.
    ['login', 'a', 'b'],
    ['login', 'a', '--', 'b'],
  ]
  for (const args of command)
    assert.equal(isLoginCommand(args), true, args.join(' '))
  for (const args of gateway)
    assert.equal(isLoginCommand(args), false, args.join(' '))
})
