/** 按键串行：同一键的操作依次执行，前一个失败不影响后一个；队列空了自动清键。 */
export function createKeyedQueue(): <T>(key: string, task: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>()
  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).then(task, task)
    const settled = run.then(() => undefined, () => undefined)
    tails.set(key, settled)
    void settled.finally(() => {
      if (tails.get(key) === settled) tails.delete(key)
    })
    return run
  }
}
