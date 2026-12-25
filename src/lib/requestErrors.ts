import type { Request, RequestHandler, Response } from 'express'
import type { Logger } from '../types.js'

/** The answer to a request the gateway itself failed on. */
export const internalError = (res: Response) =>
  res.status(500).json({
    jsonrpc: '2.0',
    error: {
      code: -32603,
      message: 'Internal server error',
    },
    id: null,
  })

/**
 * An async route handler, for Express 4, which drops the promise it returns:
 * one that rejects there is an unhandled rejection, and ends the process with
 * every client's session. Here the request that failed is answered 500, or
 * its response cut off if one has begun, and the gateway serves the others.
 * eslint.config.js refuses an async route without it.
 */
export const answered =
  (
    logger: Logger,
    handler: (req: Request, res: Response) => Promise<unknown>,
  ): RequestHandler =>
  async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      logger.error('Error handling MCP request:', error)
      if (!res.headersSent) internalError(res)
      // One already answered whole is left to arrive.
      else if (!res.writableEnded) res.destroy()
    }
  }
