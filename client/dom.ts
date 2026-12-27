export type Command =
  | { cmd: "push_patch"; url: string }
  | { cmd: "replace_patch"; url: string }
  | { cmd: "redirect"; url: string }
  | { cmd: "push_event"; name: string; detail: unknown }

export type Operation = { target: string } & (
  | { op: "text"; value: string }
  | { op: "attr"; name: string; value: string }
  | { op: "remove_attr"; name: string }
  | { op: "remove" }
  | { op: "replace"; html: string }
  | { op: "append" | "insert"; html: string; before?: string }
  | { op: "move"; parent: string; before: string }
  | { op: "stream_append" | "stream_insert"; id: string; html: string; before?: string; limit?: number }
  | { op: "stream_delete"; id: string }
  | { op: "stream_reset"; html: string }
)

export type Message = {
  version?: number
  ack?: number
  commands?: Command[]
} & (
  | { op: "reset"; version: number; target: string; html: string }
  | { op: "ack" }
  | { op: "pong" }
  | { op?: never; version: number; ops: Operation[] }
)

export type ApplyOptions = {
  maxOps?: number
}

const SAFE_ATTR = /^(data-[\w-]+|aria-[\w-]+|title|class|hidden|disabled|readonly|required|tabindex|placeholder|role|alt|checked|selected|value)$/

function ensure(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid live patch")
}

function element(html: string): Element {
  ensure(typeof html === "string")
  const template = document.createElement("template")
  template.innerHTML = html.trim()
  const result = template.content.firstElementChild
  ensure(result?.id && template.content.childNodes.length === 1)
  return result
}

function fragmentNodes(html: string): Element[] {
  ensure(typeof html === "string")
  const template = document.createElement("template")
  template.innerHTML = html
  const nodes: Element[] = []
  for (const child of Array.from(template.content.children)) {
    ensure(child.id)
    nodes.push(child)
  }
  return nodes
}

function isIgnored(node: Element, scope: HTMLElement, forChildren: boolean): boolean {
  let cur: Element | null = node
  while (cur && cur !== scope) {
    if (cur.hasAttribute("w-ignore")) {
      const mode = cur.getAttribute("w-ignore")
      if (mode === "children") {
        if (forChildren || cur !== node) return true
      } else {
        return true
      }
    }
    cur = cur.parentElement
  }
  return false
}

function preserveFocus() {
  const active = document.activeElement
  if (!(active instanceof HTMLElement) || active === document.body) return () => {}
  const input = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : null
  const start = input?.selectionStart
  const end = input?.selectionEnd
  const direction = input?.selectionDirection
  return () => {
    const current = active.isConnected ? active : document.getElementById(active.id)
    if (!current || current.tagName !== active.tagName) return
    if (document.activeElement !== current) current.focus({ preventScroll: true })
    if (input && (current instanceof HTMLInputElement || current instanceof HTMLTextAreaElement)) {
      if (current !== input && current.type === input.type && current.type !== "file") current.value = input.value
      if (start != null && end != null && current.selectionStart !== null) {
        current.setSelectionRange(start, end, direction ?? undefined)
      }
    }
  }
}

function syncFormProperty(target: Element, name: string, value: string | null, undo: (() => void)[]) {
  if (name === "value" && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement)) {
    const prev = target.value
    undo.push(() => { target.value = prev })
    target.value = value ?? ""
  } else if (name === "checked" && target instanceof HTMLInputElement) {
    const prev = target.checked
    undo.push(() => { target.checked = prev })
    target.checked = value !== null && value !== "false"
  } else if (name === "selected" && target instanceof HTMLOptionElement) {
    const prev = target.selected
    undo.push(() => { target.selected = prev })
    target.selected = value !== null && value !== "false"
  }
}

function applyStreamLimit(parent: Element, limit: number | undefined, undo: (() => void)[]) {
  if (!limit || !Number.isSafeInteger(limit)) return
  const max = Math.abs(limit)
  while (parent.children.length > max) {
    const victim = limit > 0 ? parent.firstElementChild : parent.lastElementChild
    if (!victim) break
    const nextSibling = victim.nextSibling
    victim.remove()
    undo.push(() => parent.insertBefore(victim, nextSibling))
  }
}

export function apply(message: Message, scope: HTMLElement, options: ApplyOptions = {}) {
  if (message.op === "ack" || message.op === "pong") return
  const maxOps = options.maxOps ?? 128
  const undo: (() => void)[] = []
  const restore = preserveFocus()
  function find(id: string) {
    const node = document.getElementById(id)
    ensure(typeof id === "string" && id && node && node !== scope && scope.contains(node))
    return node
  }
  function anchor(parent: Element, id?: string) {
    if (!id) return null
    const node = find(id)
    ensure(node.parentNode === parent)
    return node
  }
  function change(item: Operation) {
    const target = find(item.target)
    switch (item.op) {
      case "text": {
        if (isIgnored(target, scope, true)) return
        ensure(typeof item.value === "string" && !target.childElementCount)
        const old = target.textContent
        undo.push(() => { target.textContent = old })
        target.textContent = item.value
        break
      }
      case "attr":
      case "remove_attr": {
        if (isIgnored(target, scope, false)) return
        const name = item.name
        ensure(typeof name === "string" && SAFE_ATTR.test(name))
        const old = target.getAttribute(name)
        undo.push(() => old === null ? target.removeAttribute(name) : target.setAttribute(name, old))
        if (item.op === "remove_attr") {
          target.removeAttribute(name)
          syncFormProperty(target, name, null, undo)
        } else {
          ensure(typeof item.value === "string")
          target.setAttribute(name, item.value)
          syncFormProperty(target, name, item.value, undo)
        }
        break
      }
      case "replace": {
        if (isIgnored(target, scope, false)) return
        const next = element(item.html)
        ensure(next.id === item.target)
        // Preserve any w-ignore descendants inside the replaced subtree.
        for (const ignored of Array.from(target.querySelectorAll("[w-ignore]"))) {
          if (!ignored.id) continue
          const placeholder = next.querySelector(`#${CSS.escape(ignored.id)}`)
          if (placeholder) {
            const mode = ignored.getAttribute("w-ignore")
            if (mode === "children") {
              placeholder.replaceChildren(...Array.from(ignored.childNodes))
            } else {
              placeholder.replaceWith(ignored)
            }
          }
        }
        undo.push(() => next.replaceWith(target))
        target.replaceWith(next)
        break
      }
      case "insert":
      case "append": {
        if (isIgnored(target, scope, true)) return
        const next = element(item.html)
        ensure(!document.getElementById(next.id))
        ensure(item.op === "append" ? !item.before : item.before)
        target.insertBefore(next, anchor(target, item.before))
        undo.push(() => next.remove())
        break
      }
      case "move":
      case "remove": {
        if (isIgnored(target, scope, false)) return
        const parent = target.parentElement!
        const next = target.nextSibling
        if (item.op === "move") {
          ensure(parent === find(item.parent))
          parent.insertBefore(target, anchor(parent, item.before))
        } else target.remove()
        undo.push(() => parent.insertBefore(target, next))
        break
      }
      case "stream_append":
      case "stream_insert": {
        if (isIgnored(target, scope, true)) return
        const next = element(item.html)
        ensure(next.id === item.id)
        const existing = document.getElementById(item.id)
        if (existing && existing.parentNode === target) {
          undo.push(() => next.replaceWith(existing))
          existing.replaceWith(next)
        } else {
          ensure(!existing)
          const ref = item.op === "stream_insert"
            ? (item.before ? anchor(target, item.before) : target.firstElementChild)
            : null
          target.insertBefore(next, ref)
          undo.push(() => next.remove())
        }
        applyStreamLimit(target, item.limit, undo)
        break
      }
      case "stream_delete": {
        if (isIgnored(target, scope, true)) return
        const existing = document.getElementById(item.id)
        if (existing && existing.parentNode === target) {
          const next = existing.nextSibling
          existing.remove()
          undo.push(() => target.insertBefore(existing, next))
        }
        break
      }
      case "stream_reset": {
        if (isIgnored(target, scope, true)) return
        const prev = Array.from(target.childNodes)
        const nextNodes = fragmentNodes(item.html)
        undo.push(() => target.replaceChildren(...prev))
        target.replaceChildren(...nextNodes)
        break
      }
      default: throw new Error("Unsupported live operation")
    }
  }
  try {
    if (message.op === "reset") change({ ...message, op: "replace" })
    else {
      ensure(message.op === undefined && Array.isArray(message.ops) && message.ops.length <= maxOps)
      for (const op of message.ops) change(op)
    }
  } catch (error) {
    for (const revert of undo.reverse()) revert()
    throw error
  } finally {
    restore()
  }
}
