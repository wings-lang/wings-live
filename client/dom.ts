export type Operation = { target: string } & (
  | { op: "text"; value: string }
  | { op: "attr"; name: string; value: string }
  | { op: "remove_attr"; name: string }
  | { op: "remove" }
  | { op: "replace"; html: string }
  | { op: "append" | "insert"; html: string; before?: string }
  | { op: "move"; parent: string; before: string }
)

export type Message = { version: number } & (
  | { op: "reset"; target: string; html: string }
  | { op?: never; ops: Operation[] }
)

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

export function apply(message: Message, scope: HTMLElement) {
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
        ensure(typeof item.value === "string" && !target.childElementCount)
        const old = target.textContent
        undo.push(() => { target.textContent = old })
        target.textContent = item.value
        break
      }
      case "attr":
      case "remove_attr": {
        const name = item.name
        ensure(typeof name === "string" && /^(data-[\w-]+|aria-[\w-]+|title|class|hidden|disabled|readonly|required|tabindex|placeholder|role|alt|checked|selected|value)$/.test(name))
        const old = target.getAttribute(name)
        undo.push(() => old === null ? target.removeAttribute(name) : target.setAttribute(name, old))
        if (item.op === "remove_attr") target.removeAttribute(name)
        else {
          ensure(typeof item.value === "string")
          target.setAttribute(name, item.value)
        }
        break
      }
      case "replace": {
        const next = element(item.html)
        ensure(next.id === item.target)
        undo.push(() => next.replaceWith(target))
        target.replaceWith(next)
        break
      }
      case "insert":
      case "append": {
        const next = element(item.html)
        ensure(!document.getElementById(next.id))
        ensure(item.op === "append" ? !item.before : item.before)
        target.insertBefore(next, anchor(target, item.before))
        undo.push(() => next.remove())
        break
      }
      case "move":
      case "remove": {
        const parent = target.parentElement!
        const next = target.nextSibling
        if (item.op === "move") {
          ensure(parent === find(item.parent))
          parent.insertBefore(target, anchor(parent, item.before))
        } else target.remove()
        undo.push(() => parent.insertBefore(target, next))
        break
      }
      default: throw new Error("Unsupported live operation")
    }
  }
  try {
    if (message.op === "reset") change({ ...message, op: "replace" })
    else {
      ensure(message.op === undefined && Array.isArray(message.ops) && message.ops.length <= 128)
      for (const op of message.ops) change(op)
    }
  } catch (error) {
    for (const revert of undo.reverse()) revert()
    throw error
  } finally {
    restore()
  }
}
