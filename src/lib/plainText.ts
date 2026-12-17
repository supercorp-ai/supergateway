import type { Response } from 'express'

/**
 * Answers with `text` as plain text. Express would otherwise send a string
 * as `text/html`, and some of these answers repeat what the request said (an
 * SSE session id from the query string): as plain text, with sniffing off, a
 * browser shows it as it is and never reads it as a page. The status and the
 * words are the caller's, as they always were.
 */
export const sendPlainText = (res: Response, text: string) => {
  res.type('text/plain').set('X-Content-Type-Options', 'nosniff').send(text)
}
