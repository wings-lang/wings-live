import { apply, type Message } from "./dom.ts"

type Params = Record<string, string | number | boolean>
type Options = { scope?: HTMLElement; retryMs?: number; onReady?: () => void }

export function connectLive(url: string, options: Options = {}) {
  const scope = options.scope ?? document.body
  const listeners = new AbortController()
  let socket: WebSocket | null = null
  let version = 0
  let resync = false
  let closed = false
  let retry: number | undefined
  let watchdog: number | undefined
  let delay = options.retryMs ?? 500

  function send(event: string, params: Params = {}) {
    if (closed || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 32768) return false
    if (event !== "reset" && (!version || resync)) return false
    const payload = JSON.stringify({ event, params })
    if (new TextEncoder().encode(payload).length > 4096) return false
    socket.send(payload)
    return true
  }

  function expectSnapshot() {
    window.clearTimeout(watchdog)
    watchdog = window.setTimeout(() => socket?.close(), 5000)
  }

  function recover() {
    if (resync) return
    resync = true
    if (!send("reset")) socket?.close()
    else expectSnapshot()
  }

  function receive(raw: string) {
    let first = false
    try {
      const message: Message = JSON.parse(raw)
      if (!Number.isSafeInteger(message.version) || message.version < 1) return recover()
      if (message.version <= version) return
      if (message.op !== "reset" && (!version || resync || message.version !== version + 1)) return recover()
      apply(message, scope)
      first = version === 0
      version = message.version
      resync = false
      delay = options.retryMs ?? 500
      window.clearTimeout(watchdog)
    } catch {
      recover()
      return
    }
    if (first) options.onReady?.()
  }

  function open() {
    if (closed) return
    version = 0
    resync = false
    const current = new WebSocket(url)
    socket = current
    current.onopen = () => { if (current === socket) expectSnapshot() }
    current.onmessage = event => { if (current === socket) receive(event.data) }
    current.onclose = () => {
      if (closed || current !== socket) return
      socket = null
      window.clearTimeout(watchdog)
      retry = window.setTimeout(open, delay)
      delay = Math.min(10000, delay * 2)
    }
  }

  function dispatch(event: Event) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return
    const attr = `w-${event.type}`
    const source = event.target.closest(`[${attr}]`)
    const name = source?.getAttribute(attr)
    if (!source || !name || !scope.contains(source)) return
    const params: Params = Object.create(null)
    if (source instanceof HTMLFormElement) {
      for (const [key, value] of new FormData(source, (event as SubmitEvent).submitter)) {
        if (typeof value !== "string" || key in params) return
        params[key] = value
      }
    } else if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement || event.target instanceof HTMLTextAreaElement) {
      const field = event.target
      params[field.name || "value"] = field instanceof HTMLInputElement && field.type === "checkbox" ? field.checked : field.value
    }
    for (const attribute of source.attributes) {
      if (attribute.name.startsWith("w-value-")) params[attribute.name.slice(8)] = attribute.value
    }
    if (send(name, params)) event.preventDefault()
  }

  for (const type of ["click", "submit", "change"]) {
    scope.addEventListener(type, dispatch, { signal: listeners.signal })
  }
  open()
  return {
    send,
    close() {
      closed = true
      listeners.abort()
      window.clearTimeout(watchdog)
      window.clearTimeout(retry)
      socket?.close()
      socket = null
    },
  }
}
