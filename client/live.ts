import { apply, type Command, type Message } from "./dom.ts"

export type ParamValue = string | number | boolean | string[]
export type Params = Record<string, ParamValue>
export type ConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected"

export type HookContext = {
  el: HTMLElement
  pushEvent: (event: string, params?: Params) => number
  handleEvent: (name: string, fn: (detail: unknown) => void) => void
}

export type Hook = {
  mounted?: (el: HTMLElement, ctx: HookContext) => void
  beforeUpdate?: (el: HTMLElement, ctx: HookContext) => void
  updated?: (el: HTMLElement, ctx: HookContext) => void
  destroyed?: (el: HTMLElement, ctx: HookContext) => void
  disconnected?: (el: HTMLElement, ctx: HookContext) => void
  reconnected?: (el: HTMLElement, ctx: HookContext) => void
}

export type Options = {
  scope?: HTMLElement
  retryMs?: number
  heartbeatMs?: number
  heartbeatTimeoutMs?: number
  maxEventBytes?: number
  maxMessageBytes?: number
  maxOps?: number
  syncUrl?: boolean
  hooks?: Record<string, Hook>
  onReady?: () => void
  onStateChange?: (state: ConnectionState) => void
  onEvent?: (name: string, detail: unknown) => void
  onAck?: (ref: number) => void
  onNavigate?: (url: string) => void
}

type PendingItem = {
  el?: HTMLElement
  submitter?: HTMLElement
  restoreText?: string
  wasDisabled?: boolean
}

type HookInstance = {
  name: string
  hook: Hook
  ctx: HookContext
  handlers: Map<string, Set<(detail: unknown) => void>>
}

function safeSameOrigin(url: string): string | null {
  try {
    const resolved = new URL(url, window.location.href)
    if (resolved.origin !== window.location.origin) return null
    return resolved.pathname + resolved.search + resolved.hash
  } catch {
    return null
  }
}

function safeRedirectUrl(url: string): string | null {
  try {
    const resolved = new URL(url, window.location.href)
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null
    return resolved.href
  } catch {
    return null
  }
}

export function connectLive(url: string, options: Options = {}) {
  const scope = options.scope ?? document.body
  const listeners = new AbortController()
  const encoder = new TextEncoder()
  const maxEventBytes = options.maxEventBytes ?? 4096
  const maxMessageBytes = options.maxMessageBytes ?? 262144
  const heartbeatMs = options.heartbeatMs ?? 25000
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 5000

  let socket: WebSocket | null = null
  let version = 0
  let resync = false
  let closed = false
  let hasConnectedOnce = false
  let nextRef = 1
  let state: ConnectionState = "connecting"
  let retry: number | undefined
  let watchdog: number | undefined
  let hbInterval: number | undefined
  let hbTimeout: number | undefined
  let delay = options.retryMs ?? 500

  const pending = new Map<number, PendingItem>()
  const debounceTimers = new Map<Element, number>()
  const throttleUntil = new Map<Element, number>()
  const throttleTrailing = new Map<Element, number>()
  const activeHooks = new Map<HTMLElement, HookInstance>()

  function setState(next: ConnectionState) {
    if (state === next) return
    state = next
    scope.setAttribute("data-w-state", next)
    options.onStateChange?.(next)
  }

  function clearTimers() {
    window.clearTimeout(watchdog)
    window.clearInterval(hbInterval)
    window.clearTimeout(hbTimeout)
    hbInterval = undefined
    hbTimeout = undefined
  }

  function markPending(ref: number, source?: Element, submitter?: Element | null) {
    if (!(source instanceof HTMLElement)) return
    const item: PendingItem = { el: source }
    source.setAttribute("data-w-pending", "")
    source.setAttribute("aria-busy", "true")
    const btn = (submitter instanceof HTMLElement ? submitter : null)
      ?? (source instanceof HTMLFormElement ? source.querySelector<HTMLElement>("[w-disable-with], button[type=submit], button:not([type])") : source)
    if (btn && (btn.hasAttribute("w-disable-with") || btn instanceof HTMLButtonElement)) {
      const label = btn.getAttribute("w-disable-with")
      if (label !== null) {
        item.submitter = btn
        item.restoreText = btn.textContent ?? ""
        item.wasDisabled = "disabled" in btn ? Boolean((btn as HTMLButtonElement).disabled) : false
        if ("disabled" in btn) (btn as HTMLButtonElement).disabled = true
        btn.textContent = label
      }
    }
    pending.set(ref, item)
  }

  function clearPending(ref: number) {
    const item = pending.get(ref)
    if (!item) return
    pending.delete(ref)
    const el = item.el
    if (el) {
      let stillPending = false
      for (const other of pending.values()) {
        if (other.el === el) { stillPending = true; break }
      }
      if (!stillPending) {
        el.removeAttribute("data-w-pending")
        el.removeAttribute("aria-busy")
      }
    }
    if (item.submitter) {
      if ("disabled" in item.submitter) (item.submitter as HTMLButtonElement).disabled = Boolean(item.wasDisabled)
      if (item.restoreText !== undefined) item.submitter.textContent = item.restoreText
    }
    options.onAck?.(ref)
  }

  function clearAllPending() {
    for (const ref of Array.from(pending.keys())) clearPending(ref)
  }

  function syncHooks(phase: "before" | "after") {
    const registry = options.hooks
    if (!registry) return
    if (phase === "before") {
      for (const [el, inst] of activeHooks) {
        if (el.isConnected) inst.hook.beforeUpdate?.(el, inst.ctx)
      }
      return
    }
    for (const [el, inst] of Array.from(activeHooks)) {
      if (!el.isConnected || !scope.contains(el)) {
        inst.hook.destroyed?.(el, inst.ctx)
        activeHooks.delete(el)
      } else {
        inst.hook.updated?.(el, inst.ctx)
      }
    }
    for (const node of Array.from(scope.querySelectorAll<HTMLElement>("[w-hook]"))) {
      if (activeHooks.has(node)) continue
      const name = node.getAttribute("w-hook")
      if (!name) continue
      const hook = registry[name]
      if (!hook) continue
      const handlers = new Map<string, Set<(detail: unknown) => void>>()
      const ctx: HookContext = {
        el: node,
        pushEvent(event: string, params: Params = {}) { return sendWithRef(event, params) },
        handleEvent(eventName: string, fn: (detail: unknown) => void) {
          let set = handlers.get(eventName)
          if (!set) { set = new Set(); handlers.set(eventName, set) }
          set.add(fn)
        },
      }
      activeHooks.set(node, { name, hook, ctx, handlers })
      hook.mounted?.(node, ctx)
    }
  }

  function runCommands(commands?: Command[]) {
    if (!Array.isArray(commands)) return
    for (const cmd of commands) {
      if (cmd.cmd === "push_patch") {
        const safe = safeSameOrigin(cmd.url)
        if (safe) window.history.pushState({ wingsLive: true }, "", safe)
      } else if (cmd.cmd === "replace_patch") {
        const safe = safeSameOrigin(cmd.url)
        if (safe) window.history.replaceState({ wingsLive: true }, "", safe)
      } else if (cmd.cmd === "redirect") {
        const safe = safeRedirectUrl(cmd.url)
        if (safe) {
          if (options.onNavigate) options.onNavigate(safe)
          else window.location.assign(safe)
        }
      } else if (cmd.cmd === "push_event") {
        scope.dispatchEvent(new CustomEvent(`wings:${cmd.name}`, { detail: cmd.detail }))
        options.onEvent?.(cmd.name, cmd.detail)
        for (const inst of activeHooks.values()) {
          const listenersForEvent = inst.handlers.get(cmd.name)
          if (listenersForEvent) {
            for (const fn of listenersForEvent) fn(cmd.detail)
          }
        }
      }
    }
  }

  function sendWithRef(event: string, params: Params = {}, source?: Element, submitter?: Element | null): number {
    if (closed || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 32768) return 0
    if (event !== "reset" && (!version || resync)) return 0
    const ref = event === "reset" ? 0 : nextRef++
    const body = ref > 0 ? { event, params, ref } : { event, params }
    const payload = JSON.stringify(body)
    if (encoder.encode(payload).length > maxEventBytes) return 0
    socket.send(payload)
    if (ref > 0) markPending(ref, source, submitter)
    return ref
  }

  function send(event: string, params: Params = {}): boolean {
    return sendWithRef(event, params) > 0 || (event === "reset" && socket?.readyState === WebSocket.OPEN)
  }

  function expectSnapshot() {
    window.clearTimeout(watchdog)
    watchdog = window.setTimeout(() => socket?.close(), 5000)
  }

  function startHeartbeat(current: WebSocket) {
    if (heartbeatMs <= 0) return
    window.clearInterval(hbInterval)
    hbInterval = window.setInterval(() => {
      if (closed || current !== socket || current.readyState !== WebSocket.OPEN) return
      current.send('{"op":"ping"}')
      window.clearTimeout(hbTimeout)
      hbTimeout = window.setTimeout(() => {
        if (current === socket) current.close()
      }, heartbeatTimeoutMs)
    }, heartbeatMs)
  }

  function recover() {
    if (resync) return
    resync = true
    if (socket?.readyState !== WebSocket.OPEN) { socket?.close(); return }
    socket.send('{"event":"reset","params":{}}')
    expectSnapshot()
  }

  function receive(raw: string) {
    if (encoder.encode(raw).length > maxMessageBytes) return recover()
    window.clearTimeout(hbTimeout)
    hbTimeout = undefined
    let first = false
    try {
      const message: Message = JSON.parse(raw)
      if (message.op === "pong") return
      if (message.op === "ack") {
        if (typeof message.ack === "number" && message.ack > 0) clearPending(message.ack)
        runCommands(message.commands)
        return
      }
      const ver = message.version
      if (!Number.isSafeInteger(ver) || !ver || ver < 1) return recover()
      if (ver <= version) {
        if (typeof message.ack === "number" && message.ack > 0) clearPending(message.ack)
        return
      }
      if (message.op !== "reset" && (!version || resync || ver !== version + 1)) return recover()
      syncHooks("before")
      apply(message, scope, { maxOps: options.maxOps })
      first = version === 0
      version = ver
      resync = false
      delay = options.retryMs ?? 500
      window.clearTimeout(watchdog)
      if (typeof message.ack === "number" && message.ack > 0) clearPending(message.ack)
      syncHooks("after")
      runCommands(message.commands)
      if (first) {
        const wasReconnect = hasConnectedOnce
        hasConnectedOnce = true
        setState("connected")
        if (wasReconnect) {
          for (const [el, inst] of activeHooks) inst.hook.reconnected?.(el, inst.ctx)
        }
      }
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
    setState(hasConnectedOnce ? "reconnecting" : "connecting")
    const current = new WebSocket(url)
    socket = current
    current.onopen = () => {
      if (current !== socket) return
      expectSnapshot()
      startHeartbeat(current)
    }
    current.onmessage = event => { if (current === socket) receive(String(event.data)) }
    current.onclose = () => {
      if (closed || current !== socket) return
      socket = null
      clearTimers()
      clearAllPending()
      setState("reconnecting")
      for (const [el, inst] of activeHooks) inst.hook.disconnected?.(el, inst.ctx)
      retry = window.setTimeout(open, delay)
      delay = Math.min(10000, delay * 2)
    }
  }

  function collectParams(source: Element, event: Event): Params | null {
    const params: Params = Object.create(null)
    if (source instanceof HTMLFormElement) {
      for (const [key, value] of new FormData(source, (event as SubmitEvent).submitter)) {
        if (typeof value !== "string") return null
        if (key in params) {
          const existing = params[key]
          params[key] = Array.isArray(existing) ? [...existing, value] : [String(existing), value]
        } else {
          params[key] = value
        }
      }
    } else if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement || event.target instanceof HTMLTextAreaElement) {
      const field = event.target
      if (field instanceof HTMLSelectElement && field.multiple) {
        params[field.name || "value"] = Array.from(field.selectedOptions).map(o => o.value)
      } else {
        params[field.name || "value"] = field instanceof HTMLInputElement && field.type === "checkbox" ? field.checked : field.value
      }
    }
    if (event instanceof KeyboardEvent) params.key = event.key
    for (const attribute of source.attributes) {
      if (attribute.name.startsWith("w-value-")) params[attribute.name.slice(8)] = attribute.value
    }
    return params
  }

  function dispatchNow(source: Element, name: string, event: Event) {
    const params = collectParams(source, event)
    if (!params) return
    const submitter = event instanceof SubmitEvent ? event.submitter : null
    if (sendWithRef(name, params, source, submitter) > 0 && (event.type === "submit" || event.type === "click")) {
      event.preventDefault()
    }
  }

  function dispatch(event: Event) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return
    const typeMap: Record<string, string> = { focusin: "focus", focusout: "blur" }
    const mapped = typeMap[event.type] ?? event.type
    const attr = `w-${mapped}`
    const source = event.target.closest(`[${attr}]`)
    const name = source?.getAttribute(attr)
    if (!source || !name || !scope.contains(source)) return
    if (event instanceof KeyboardEvent) {
      const keyFilter = source.getAttribute("w-key")
      if (keyFilter && !keyFilter.split(",").map(k => k.trim()).includes(event.key)) return
    }
    const debounceAttr = source.getAttribute("w-debounce")
    const throttleAttr = source.getAttribute("w-throttle")
    if (debounceAttr === "blur" && mapped === "input") {
      source.addEventListener("blur", () => dispatchNow(source, name, event), { once: true, signal: listeners.signal })
      return
    }
    const debounceMs = debounceAttr ? Number(debounceAttr) : 0
    if (debounceMs > 0 && Number.isFinite(debounceMs)) {
      const prev = debounceTimers.get(source)
      if (prev) window.clearTimeout(prev)
      if (event.type === "submit") event.preventDefault()
      debounceTimers.set(source, window.setTimeout(() => {
        debounceTimers.delete(source)
        dispatchNow(source, name, event)
      }, debounceMs))
      return
    }
    const throttleMs = throttleAttr ? Number(throttleAttr) : 0
    if (throttleMs > 0 && Number.isFinite(throttleMs)) {
      const now = Date.now()
      const until = throttleUntil.get(source) ?? 0
      if (now < until) {
        const prev = throttleTrailing.get(source)
        if (prev) window.clearTimeout(prev)
        if (event.type === "submit") event.preventDefault()
        throttleTrailing.set(source, window.setTimeout(() => {
          throttleTrailing.delete(source)
          throttleUntil.set(source, Date.now() + throttleMs)
          dispatchNow(source, name, event)
        }, until - now))
        return
      }
      throttleUntil.set(source, now + throttleMs)
    }
    dispatchNow(source, name, event)
  }

  scope.setAttribute("data-w-state", state)
  for (const type of ["click", "submit", "change", "input", "keydown", "focusin", "focusout"]) {
    scope.addEventListener(type, dispatch, { signal: listeners.signal })
  }
  if (options.syncUrl !== false) {
    window.addEventListener("popstate", () => {
      sendWithRef("navigate", {
        path: window.location.pathname,
        search: window.location.search,
        hash: window.location.hash,
      })
    }, { signal: listeners.signal })
  }
  syncHooks("after")
  open()
  return {
    send,
    sendWithRef,
    state: () => state,
    close() {
      closed = true
      listeners.abort()
      clearTimers()
      window.clearTimeout(retry)
      for (const t of debounceTimers.values()) window.clearTimeout(t)
      for (const t of throttleTrailing.values()) window.clearTimeout(t)
      debounceTimers.clear()
      throttleTrailing.clear()
      clearAllPending()
      for (const [el, inst] of Array.from(activeHooks)) {
        inst.hook.destroyed?.(el, inst.ctx)
      }
      activeHooks.clear()
      socket?.close()
      socket = null
      setState("disconnected")
    },
  }
}
