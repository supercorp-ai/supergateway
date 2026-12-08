// A browser, as far as the connect page's tests need one: it keeps each
// site's cookies (by host and path, gone at Max-Age=0), sends them back,
// and follows redirects. `rewrite` sends a URL elsewhere, as a proxy in
// front of a gateway would: cookies stay with the URL the browser sees.

export interface Visit {
  response: Response
  /** Where the browser ended. */
  url: string
  body: string
  /** Every address it went through, the first included. */
  visited: string[]
}

interface Cookie {
  value: string
  path: string
}

export class Browser {
  /** Every Set-Cookie header received, as sent. */
  readonly setCookies: string[] = []
  private readonly jar = new Map<string, Map<string, Cookie>>()

  constructor(private readonly rewrite: (url: string) => string = (u) => u) {}

  /** The cookies kept for `host`, by name. */
  cookies(host: string) {
    return new Map(
      [...(this.jar.get(host) ?? new Map<string, Cookie>())].map(
        ([name, cookie]) => [name, cookie.value],
      ),
    )
  }

  /** Forgets every cookie, as another browser would have none. */
  clear() {
    this.jar.clear()
  }

  async request(url: string, init: RequestInit = {}) {
    const at = new URL(url)
    const headers = new Headers(init.headers)
    const sent = [...(this.jar.get(at.host) ?? new Map<string, Cookie>())]
      .filter(([, cookie]) => at.pathname.startsWith(cookie.path))
      .map(([name, cookie]) => `${name}=${cookie.value}`)
    if (sent.length) headers.set('cookie', sent.join('; '))
    const response = await fetch(this.rewrite(url), {
      ...init,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    })
    for (const line of response.headers.getSetCookie()) {
      this.setCookies.push(line)
      const [pair, ...attributes] = line.split(';').map((part) => part.trim())
      const at_ = pair.indexOf('=')
      const name = pair.slice(0, at_)
      const path =
        attributes.find((a) => a.toLowerCase().startsWith('path='))?.slice(5) ??
        '/'
      const gone = attributes.some((a) => a.toLowerCase() === 'max-age=0')
      let site = this.jar.get(at.host)
      if (!site) this.jar.set(at.host, (site = new Map()))
      if (gone) site.delete(name)
      else site.set(name, { value: pair.slice(at_ + 1), path })
    }
    return response
  }

  /** `url`, and wherever it redirects to, as GETs after the first. */
  async follow(url: string, init: RequestInit = {}): Promise<Visit> {
    const visited = [url]
    let response = await this.request(url, init)
    for (let hops = 0; hops < 20; hops++) {
      const location = response.headers.get('location')
      if (response.status < 300 || response.status > 399 || !location) break
      await response.body?.cancel()
      url = new URL(location, url).href
      visited.push(url)
      response = await this.request(url)
    }
    return { response, url, body: await response.text(), visited }
  }

  /**
   * Opens a connect link as a person does: its page, then its button,
   * which posts to it from the page's origin.
   */
  async connect(link: string, origin = new URL(link).origin) {
    const page = await this.request(link)
    await page.text()
    return this.follow(link, { method: 'POST', headers: { origin } })
  }
}
