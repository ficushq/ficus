import { spyOn } from 'bun:test'
import { db } from '../db'

/**
 * The next `count` selects run at once, but their callers get the rows only after `release`. Lets a
 * test make a change while a read is under way, with rows from before it. Later selects are normal.
 */
export function holdNextSelects(count = 1) {
  const gate = Promise.withResolvers<void>()
  const allRead = Promise.withResolvers<void>()
  let unread = count
  const realSelect = db.select.bind(db) as (...args: unknown[]) => object

  // The query runs when the finished builder is awaited, so the wrapper follows the chain to `then`.
  const held = (builder: object): object =>
    new Proxy(builder, {
      get(target, key) {
        const value = Reflect.get(target, key)
        if (typeof value !== 'function') return value
        if (key !== 'then') return (...args: unknown[]) => held(value.apply(target, args))
        return (resolve: (rows: unknown) => unknown, reject: (error: unknown) => unknown) =>
          Promise.resolve(target)
            .then(async (rows) => {
              if (--unread === 0) allRead.resolve()
              await gate.promise
              return rows
            })
            .catch((error) => {
              allRead.reject(error)
              throw error
            })
            .then(resolve, reject)
      },
    })

  const spy = spyOn(db, 'select')
  for (let i = 0; i < count; i++) {
    spy.mockImplementationOnce(((...args: unknown[]) => held(realSelect(...args))) as unknown as typeof db.select)
  }
  return {
    /** Resolves once the database has answered every held select. */
    read: allRead.promise,
    /** Hands the rows over and stops intercepting. Safe to call twice. */
    release: () => {
      gate.resolve()
      spy.mockRestore()
    },
  }
}
