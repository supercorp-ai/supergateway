/**
 * How long a user's views are kept after their last request, in ms: a user
 * who comes back later gets new ones, their grant read from the store, with
 * no new login.
 */
export const USER_IDLE = 30 * 60_000

/** How many users' views are kept at most: the least recently used go. */
export const USERS_KEPT = 1000

/**
 * What the gateway keeps for each user of a server that signs in each user
 * (`tokenSharing: "user"`): their view of each server, its sign-in state,
 * and whatever is worked out for them (whether a server speaks a version),
 * so that memory is bounded on a long-running gateway with many users.
 *
 * A user's views go together once they have sent nothing for USER_IDLE, or
 * when more than USERS_KEPT users are kept (least recently used first),
 * unless a login of theirs runs here. Nothing else is held open for them:
 * a session or stream they still have keeps the view it was opened with
 * until it ends, and requests after the views went get new ones.
 */
export class UserViews {
  // In order of last use, the least recent first.
  private readonly users = new Map<string, User>()

  constructor(
    private readonly limits: { idle: number; kept: number } = {
      idle: USER_IDLE,
      kept: USERS_KEPT,
    },
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * `owner`'s view as user `id` has it: kept, or made, the user counted as
   * active now. `busy` says whether it must be kept, whatever its age.
   */
  of<T extends object>(
    id: string,
    owner: object,
    make: () => T,
    busy?: (view: T) => boolean,
  ): T {
    this.sweep()
    let user = this.users.get(id)
    if (user) this.users.delete(id)
    else user = { used: 0, views: new WeakMap(), busy: new Set() }
    user.used = this.now()
    this.users.set(id, user)
    let view = user.views.get(owner) as T | undefined
    if (!view) {
      const made = make()
      user.views.set(owner, (view = made))
      if (busy) user.busy.add(() => busy(made))
    }
    this.trim(id)
    return view
  }

  /** `owner`'s view of each user kept. */
  viewsOf<T extends object>(owner: object): T[] {
    return [...this.users.values()].flatMap((user) => {
      const view = user.views.get(owner) as T | undefined
      return view ? [view] : []
    })
  }

  /** How many users are kept. */
  get size() {
    return this.users.size
  }

  // Users idle past the limit go, the least recent first.
  private sweep() {
    const since = this.now() - this.limits.idle
    for (const [id, user] of this.users) {
      if (user.used > since) break
      if (!busy(user)) this.users.delete(id)
    }
  }

  // Past the cap, the least recently used go; never the one asking.
  private trim(asking: string) {
    if (this.users.size > this.limits.kept)
      [...this.users].some(([id, user]) => {
        if (id !== asking && !busy(user)) this.users.delete(id)
        return this.users.size <= this.limits.kept
      })
  }
}

interface User {
  used: number
  /** By owner: a server, a source, whatever else keeps something per user. */
  views: WeakMap<object, object>
  busy: Set<() => boolean>
}

const busy = (user: User) => [...user.busy].some((check) => check())

let views = new UserViews()

/** The views of this process's users. */
export const userViews = () => views

/**
 * @internal For tests: the views kept with these limits and clock, until
 * the returned function puts back the defaults.
 */
export function keepUserViews(
  limits: { idle: number; kept: number },
  now?: () => number,
) {
  views = new UserViews(limits, now)
  return () => {
    views = new UserViews()
  }
}
