import type {
  JSONRPCMessage,
  JSONRPCRequest,
  JSONRPCResponse,
} from '@modelcontextprotocol/sdk/types.js'
import type { Logger } from '../types.js'
import type { StartPeer } from './childHandoff.js'

// What a tool name may be: 1 to 128 of these characters (MCP 2025-11-25).
export const VALID_NAME = /^[A-Za-z0-9_.-]{1,128}$/
const INVALID_PARAMS = -32602

const isRequest = (message: JSONRPCMessage): message is JSONRPCRequest =>
  'method' in message && 'id' in message

const isResponse = (
  message: any,
): message is JSONRPCMessage & { id: string | number } =>
  'id' in message && !('method' in message)

type ToolsListResult = { tools?: unknown; [key: string]: unknown }

const nameOf = (tool: unknown) => {
  const name = (tool as { name?: unknown } | null)?.name
  return typeof name === 'string' ? name : undefined
}

/**
 * The tools a client sees of a server, as --toolPrefix, --tools and a config
 * file's `toolNames` set them: only the tools listed, if a list is given; a
 * renamed tool by exactly its new name; every other with the prefix before
 * its name. The only place the gateway rewrites what passes between a client
 * and its server, and only `tools/list` results and `tools/call` requests:
 * every other message passes as it is.
 *
 * `tools` and the keys of `toolNames` are the server's own names. A renamed
 * tool is not callable by its old name. A tool whose name, prefixed, is
 * another's new name is left out: calls by that name go to the renamed one.
 */
export class ToolNames {
  // Names already warned about, so a list polled often warns once.
  private readonly warned = new Set<string>()
  // A renamed tool's server name, by the name a client calls it.
  private readonly sources: ReadonlyMap<string, string>

  private constructor(
    readonly prefix: string,
    readonly allowed: ReadonlySet<string> | undefined,
    private readonly renamed: ReadonlyMap<string, string>,
    private readonly logger: Logger,
  ) {
    this.sources = new Map([...renamed].map(([own, name]) => [name, own]))
  }

  /** None when nothing is set: then nothing is rewritten at all. */
  static of(
    {
      toolPrefix = '',
      tools,
      toolNames = {},
    }: {
      toolPrefix?: string
      tools?: string[]
      toolNames?: Record<string, string>
    },
    logger: Logger,
  ): ToolNames | undefined {
    // A Map: a tool may be called "constructor" or "toString".
    const renamed = new Map(Object.entries(toolNames))
    if (toolPrefix === '' && tools === undefined && renamed.size === 0)
      return undefined
    if (toolPrefix && !VALID_NAME.test(toolPrefix))
      logger.error(
        `toolPrefix "${toolPrefix}" makes tool names a client may refuse: a tool name is letters, digits, "_", "-" and "." only`,
      )
    if (tools !== undefined) {
      const allowed = new Set(tools)
      for (const own of renamed.keys())
        if (!allowed.has(own))
          logger.error(
            `toolNames renames "${own}", which "tools" leaves out, so clients don't see it`,
          )
      const newNames = new Set(renamed.values())
      for (const name of tools)
        if (newNames.has(name) && !renamed.has(name))
          logger.error(
            `"tools" lists "${name}", a new name from toolNames; "tools" takes the server's own names`,
          )
    }
    return new ToolNames(
      toolPrefix,
      tools === undefined ? undefined : new Set(tools),
      renamed,
      logger,
    )
  }

  /** The startup listing's lines for these settings. */
  describe(): string[] {
    return [
      ...(this.prefix ? [`toolPrefix: ${this.prefix}`] : []),
      ...(this.allowed
        ? [`tools: ${[...this.allowed].join(', ') || '(none)'}`]
        : []),
      ...(this.renamed.size
        ? [
            `toolNames: ${[...this.renamed]
              .map(([own, name]) => `${own} → ${name}`)
              .join(', ')}`,
          ]
        : []),
    ]
  }

  /** The server's name for a tool the client named, if the client may call it. */
  serverName(name: unknown): string | undefined {
    if (typeof name !== 'string') return undefined
    const own =
      this.sources.get(name) ??
      (name.startsWith(this.prefix) &&
      !this.renamed.has(name.slice(this.prefix.length))
        ? name.slice(this.prefix.length)
        : undefined)
    // No name is in the list either.
    return this.allowed && !this.allowed.has(own!) ? undefined : own
  }

  /**
   * A message from the client, as the server is to get it; or, for a call to
   * a tool the client can't see, the error that answers it instead. The
   * error is the one the spec has a server give for a tool it doesn't have.
   */
  inbound(
    message: JSONRPCMessage,
  ): { forward: JSONRPCMessage } | { reply: JSONRPCResponse } {
    if (!isRequest(message) || message.method !== 'tools/call')
      return { forward: message }
    const name = message.params?.name
    const own = this.serverName(name)
    if (own === undefined)
      return {
        reply: {
          jsonrpc: '2.0',
          id: message.id,
          error: { code: INVALID_PARAMS, message: `Unknown tool: ${name}` },
        } as unknown as JSONRPCResponse,
      }
    return {
      forward: { ...message, params: { ...message.params, name: own } },
    }
  }

  /**
   * A `tools/list` result, as the client is to see it. `complete` when it is
   * every tool the server has, not one page: then a rename of a tool the
   * server doesn't have is told, once.
   */
  listed<T extends ToolsListResult>(result: T, complete = false): T {
    if (!Array.isArray(result.tools)) return result
    const offered = new Set<string>()
    const tools = result.tools
      // A tool without a name is no tool the list allows.
      .filter((tool) => !this.allowed || this.allowed.has(nameOf(tool)!))
      .flatMap((tool) => {
        const own = nameOf(tool)
        if (own === undefined) return [tool]
        offered.add(own)
        const renamed = this.renamed.get(own)
        if (renamed !== undefined) return [{ ...tool, name: renamed }]
        const name = `${this.prefix}${own}`
        if (this.sources.has(name)) {
          this.once(
            `shadow:${name}`,
            `Tool "${own}" is left out: toolNames gives its name, "${name}", to "${this.sources.get(name)}"`,
          )
          return []
        }
        this.warnIfInvalid(name)
        return [{ ...tool, name }]
      })
    if (complete)
      for (const own of this.renamed.keys())
        if (!offered.has(own) && (!this.allowed || this.allowed.has(own)))
          this.once(
            `missing:${own}`,
            `toolNames renames "${own}", but the server has no tool by that name`,
          )
    return { ...result, tools }
  }

  private warnIfInvalid(name: string) {
    if (!this.prefix || VALID_NAME.test(name)) return
    this.once(
      `invalid:${name}`,
      `Tool "${name}" is not a valid tool name (letters, digits, "_", "-" and ".", at most 128); a client may refuse it`,
    )
  }

  private once(key: string, line: string) {
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.logger.error(line)
  }
}

/**
 * The line after two servers' tools clash: how to keep both, by renaming the
 * hidden one. `toolNames` takes the server's own name, which a prefix may
 * have changed.
 */
export const clashHint = (
  entry: string,
  id: string,
  hidden: { name: string; toolNames?: ToolNames },
) => {
  const own = hidden.toolNames?.serverName(id) ?? id
  return `${entry}: to keep both, rename it on "${hidden.name}": "toolNames": { "${own}": "<new name>" }`
}

/** Whether a tools/list answer is every tool: the first page, and the last. */
export const wholeList = (request: JSONRPCMessage, result: unknown) =>
  (request as JSONRPCRequest).params?.cursor === undefined &&
  !(result as ToolsListResult).nextCursor

/**
 * A server whose tools a client sees through `names`. It answers a call to a
 * tool the client can't see itself, and rewrites the results of the
 * `tools/list` requests it was sent.
 *
 * A JSON-RPC batch (2025-03-26) is taken message by message: WebSocket
 * passes one through as it came, and a call inside it must not reach a tool
 * the client can't see. The rest of the batch stays a batch.
 */
export const toolNamesPeer =
  (start: StartPeer, names: ToolNames): StartPeer =>
  (owner) => {
    // The tools/list requests the server has yet to answer, by id.
    const lists = new Map<string | number, JSONRPCRequest>()
    // A message from the server as the client is to see it: an answer to
    // one of them rewritten, an error as it is.
    const fromServer = (message: JSONRPCMessage) => {
      if (!isResponse(message) || !lists.has(message.id)) return message
      const request = lists.get(message.id)!
      lists.delete(message.id)
      if (!('result' in message)) return message
      return {
        ...message,
        result: names.listed(
          message.result,
          wholeList(request, message.result),
        ),
      }
    }
    const peer = start({
      ...owner,
      message: (message, line) => {
        const seen = each(message, fromServer)
        if (seen === message) owner.message(message, line)
        else owner.message(seen, JSON.stringify(seen))
      },
    })
    return {
      write: (message) => {
        const replies: JSONRPCResponse[] = []
        const sent = each(message, (item) => {
          const inbound = names.inbound(item)
          if ('forward' in inbound) {
            if (isRequest(item) && item.method === 'tools/list')
              lists.set(item.id, item)
            return inbound.forward
          }
          // Answered here: nothing of it goes to the server.
          replies.push(inbound.reply)
        })
        // As the server's own answers would: later, never inside write.
        for (const reply of replies)
          queueMicrotask(() => owner.message(reply, JSON.stringify(reply)))
        if (sent !== undefined) peer.write(sent)
      },
      end: () => peer.end(),
      stop: () => peer.stop(),
      get gone() {
        return peer.gone
      },
    }
  }

/**
 * `change` applied to a message, or to each in a batch: the message itself
 * when nothing changed, and nothing when nothing is left to send.
 */
function each(
  message: JSONRPCMessage,
  change: (item: JSONRPCMessage) => JSONRPCMessage | undefined,
): JSONRPCMessage | undefined {
  if (!Array.isArray(message)) return change(message)
  const items = message as JSONRPCMessage[]
  const changed = items.flatMap((item) => change(item) ?? [])
  if (
    changed.length === items.length &&
    changed.every((item, i) => item === items[i])
  )
    return message
  return changed.length ? (changed as unknown as JSONRPCMessage) : undefined
}
