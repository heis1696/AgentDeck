// CDP / Node inspector 客户端与小工具：perf-runtime.mjs 及其辅助脚本共用。
import http from 'node:http'
import net from 'node:net'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const round = (n, digits = 2) => (typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(digits)) : null)

export function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))
  return sorted[idx]
}

export async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

export function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}${pathname}`, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => {
        try {
          resolve(JSON.parse(data))
        } catch (err) {
          reject(err)
        }
      })
    })
    req.on('error', reject)
    req.setTimeout(3000, () => req.destroy(new Error('HTTP timeout')))
  })
}

export async function waitForTarget(port, predicate, timeoutMs, isAlive) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const list = await getJson(port, '/json/list')
      const found = Array.isArray(list) ? list.find(predicate) : null
      if (found?.webSocketDebuggerUrl) return found
    } catch {
      /* waiting for target */
    }
    if (isAlive && !isAlive()) throw new Error(`Target on port ${port} exited before becoming ready`)
    if (Date.now() > deadline) throw new Error(`Timed out waiting for debug target on port ${port}`)
    await sleep(150)
  }
}

export async function connectInspectorClient(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`WebSocket connect timeout: ${wsUrl}`)), 10_000)
    ws.onopen = () => { clearTimeout(timer); resolve() }
    ws.onerror = () => { clearTimeout(timer); reject(new Error(`WebSocket connect failed: ${wsUrl}`)) }
  })
  let seq = 0
  const pending = new Map()
  const listeners = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'))
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`))
      else resolve(msg.result)
      return
    }
    if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params)
    }
  }
  ws.onclose = () => {
    for (const [, p] of pending) p.reject(new Error('WebSocket closed (target exited?)'))
    pending.clear()
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) {
      reject(new Error(`WebSocket closed before ${method}`))
      return
    }
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const on = (method, fn) => {
    const set = listeners.get(method) ?? new Set()
    set.add(fn)
    listeners.set(method, set)
    return () => set.delete(fn)
  }
  const evaluate = async (expression, awaitPromise = true) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime.evaluate exception'
      throw new Error(desc)
    }
    return res?.result?.value
  }
  const close = () => {
    for (const [, p] of pending) p.reject(new Error('Client closed'))
    pending.clear()
    try { ws.close() } catch { /* ignore */ }
  }
  return { send, on, evaluate, close }
}
