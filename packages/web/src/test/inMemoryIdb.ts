/**
 * 轻量内存 IDBFactory 实现（支持 open / onupgradeneeded / deleteObjectStore /
 * createObjectStore / 多 store 原子事务 / get / put / delete / clear / getAll），
 * 用于在 jsdom 单测中确定性验证 IndexedDB 缓存引擎契约。
 */
export function createInMemoryIdbFactory(): IDBFactory {
  interface DbState {
    version: number
    stores: Map<string, Map<string, unknown>>
  }
  const dbs = new Map<string, DbState>()

  function makeReq<T>(run: () => T, onSettled?: () => void): IDBRequest<T> {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    }
    queueMicrotask(() => {
      try {
        req.result = run()
        req.onsuccess?.(new Event('success'))
      } catch (err) {
        req.error = (err instanceof Error ? err : new Error(String(err))) as unknown as DOMException
        req.onerror?.(new Event('error'))
      } finally {
        onSettled?.()
      }
    })
    return req as unknown as IDBRequest<T>
  }

  function makeDbHandle(state: DbState): IDBDatabase {
    const handle = {
      get version() {
        return state.version
      },
      get objectStoreNames() {
        const names = [...state.stores.keys()]
        return {
          length: names.length,
          contains: (n: string) => state.stores.has(n),
          item: (i: number) => names[i] ?? null,
          [Symbol.iterator]: () => names[Symbol.iterator](),
        } as unknown as DOMStringList
      },
      createObjectStore(name: string) {
        state.stores.set(name, new Map())
        return {} as IDBObjectStore
      },
      deleteObjectStore(name: string) {
        state.stores.delete(name)
      },
      transaction(storeNames: string | string[]) {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames]
        let pending = 0
        let completed = false
        let completeTimer: ReturnType<typeof setTimeout> | null = null

        const scheduleComplete = (): void => {
          if (completed || pending > 0) return
          if (completeTimer !== null) clearTimeout(completeTimer)
          completeTimer = setTimeout(() => {
            completeTimer = null
            if (!completed && pending === 0) {
              completed = true
              tx.oncomplete?.(new Event('complete'))
            }
          }, 0)
        }

        const track = <T,>(run: () => T): IDBRequest<T> => {
          pending += 1
          if (completeTimer !== null) {
            clearTimeout(completeTimer)
            completeTimer = null
          }
          return makeReq(run, () => {
            pending -= 1
            scheduleComplete()
          })
        }

        const tx = {
          oncomplete: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onabort: null as ((ev: Event) => void) | null,
          error: null as DOMException | null,
          objectStore(name: string) {
            if (!names.includes(name) || !state.stores.has(name)) {
              throw new Error(`Store not in transaction: ${name}`)
            }
            const map = state.stores.get(name)!
            return {
              get: (key: string) =>
                track(() => {
                  const v = map.get(key)
                  return v === undefined ? undefined : structuredClone(v)
                }),
              put: (value: { key: string }) =>
                track(() => {
                  map.set(value.key, structuredClone(value))
                  return value.key
                }),
              delete: (key: string) =>
                track(() => {
                  map.delete(key)
                  return undefined
                }),
              clear: () =>
                track(() => {
                  map.clear()
                  return undefined
                }),
              getAll: () => track(() => [...map.values()].map(v => structuredClone(v))),
            } as unknown as IDBObjectStore
          },
        }
        scheduleComplete()
        return tx as unknown as IDBTransaction
      },
      close: () => undefined,
      onversionchange: null as ((ev: IDBVersionChangeEvent) => void) | null,
    }
    return handle as unknown as IDBDatabase
  }

  return {
    open(name: string, version = 1) {
      const req = {
        result: undefined as unknown as IDBDatabase,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onblocked: null as ((ev: Event) => void) | null,
      }
      queueMicrotask(() => {
        let state = dbs.get(name)
        const isNew = state === undefined
        if (state === undefined) {
          state = { version: 0, stores: new Map() }
          dbs.set(name, state)
        }
        const handle = makeDbHandle(state)
        req.result = handle
        if (isNew || version > state.version) {
          state.version = version
          req.onupgradeneeded?.({} as IDBVersionChangeEvent)
        }
        req.onsuccess?.(new Event('success'))
      })
      return req as unknown as IDBOpenDBRequest
    },
  } as unknown as IDBFactory
}
