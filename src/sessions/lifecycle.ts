// Serialize operations on one conversation, including idle eviction and user cleanup.
export interface Queue {
  queue: Promise<unknown>
  queued: number
}

export function exclusive<A>(entry: Queue, run: () => Promise<A>): Promise<A> {
  entry.queued++
  const result = entry.queue.then(run).finally(() => {
    entry.queued--
  })
  entry.queue = result.catch(() => {})
  return result
}

export function titles() {
  const waiting = new Set<(value?: string) => void>()
  let title: string | undefined
  return {
    finish(value?: string) {
      title = value
      for (const resolve of waiting) resolve(value)
    },
    get(timeout: number) {
      if (title) return Promise.resolve(title)
      return new Promise<string | undefined>((resolve) => {
        function done(value?: string) {
          clearTimeout(timer)
          waiting.delete(done)
          resolve(value)
        }
        const timer = setTimeout(done, timeout)
        waiting.add(done)
      })
    },
  }
}
