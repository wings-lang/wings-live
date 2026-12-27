import assert from "node:assert/strict"
import { chromium, type WebSocketRoute } from "playwright-core"
import type { Message } from "../client/dom.ts"

const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? "chrome" })
try {
  const page = await browser.newPage()
  const sent: string[] = []
  const sockets: WebSocketRoute[] = []
  await page.routeWebSocket("**/live", socket => {
    sockets.push(socket)
    socket.onMessage(data => sent.push(String(data)))
  })
  await page.route("http://localhost/**", route => route.fulfill({
    contentType: "text/html",
    body: `
      <main id="panel"></main>
      <button id="inc-btn" w-click="inc" w-value-id="7" w-disable-with="Adding...">Add</button>
      <input id="search" name="q" w-input="search" w-debounce="60">
      <button id="throttled" w-click="ping_btn" w-throttle="120">Tick</button>
      <input id="key-input" name="k" w-keydown="key_press" w-key="Enter,Escape">
      <form id="multi-form" w-submit="save_tags">
        <input type="checkbox" name="tags" value="a" checked>
        <input type="checkbox" name="tags" value="b" checked>
        <button type="submit" w-disable-with="Saving...">Save</button>
      </form>
      <div id="widget" w-hook="box"></div>
    `,
  }))
  await page.goto("http://localhost/")
  await page.addScriptTag({ path: "dist/wings-live.js" })
  await page.evaluate(`
    window.__states = [];
    window.__hookLog = [];
    window.__events = [];
    window.__navs = [];
    window.live = WingsLive.connectLive('ws://localhost/live', {
      retryMs: 25,
      heartbeatMs: 0,
      maxMessageBytes: 65536,
      onStateChange: s => window.__states.push(s),
      onEvent: (name, detail) => window.__events.push([name, detail]),
      onNavigate: url => window.__navs.push(url),
      hooks: {
        box: {
          mounted(el, ctx) {
            window.__hookLog.push('mounted:' + el.id);
            ctx.handleEvent('toast', d => window.__hookLog.push('toast:' + d.msg));
          },
          beforeUpdate(el) { window.__hookLog.push('before:' + el.id); },
          updated(el) { window.__hookLog.push('updated:' + el.id); },
          disconnected() { window.__hookLog.push('disconnected'); },
          reconnected() { window.__hookLog.push('reconnected'); },
        }
      }
    });
  `)

  async function until(condition: () => boolean) {
    const deadline = Date.now() + 5000
    while (!condition()) {
      if (Date.now() > deadline) throw Error(`Timed out: ${sent}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  const push = (message: Message) => sockets.at(-1)!.send(JSON.stringify(message))
  const reset = (version: number): Message => ({
    version, op: "reset", target: "panel",
    html: `
      <main id="panel">
        <span id="count">0</span>
        <input id="controlled" value="init">
        <input id="flag" type="checkbox">
        <div id="ignored" w-ignore>keep-me</div>
        <div id="ignored-kids" w-ignore="children"><span>keep-child</span></div>
        <ul id="list"><li id="one"><input id="draft"></li><li id="two">2</li></ul>
        <ul id="feed"></ul>
      </main>
    `,
  })

  await until(() => sockets.length === 1)
  push(reset(1))
  await page.waitForSelector("#count")
  assert.equal(await page.evaluate(() => document.body.getAttribute("data-w-state")), "connected")

  // User edits #controlled and client-owned w-ignore nodes before focusing #draft
  await page.locator("#controlled").fill("user-typed")
  await page.locator("#ignored").evaluate(el => { el.textContent = "client-owned" })
  await page.locator("#ignored-kids").evaluate(el => { el.innerHTML = "<b>client-child</b>" })

  // 1. Focus preservation, keyed list ops, text escaping, form property sync, w-ignore, streams
  const field = page.locator("#draft")
  await field.fill("draft")
  await field.evaluate((node: HTMLInputElement) => node.setSelectionRange(1, 3))
  const original = await field.elementHandle()
  assert.ok(original)

  push({
    version: 2,
    ops: [
      { op: "text", target: "count", value: "<b>2</b>" },
      { op: "attr", target: "count", name: "title", value: "updated" },
      { op: "attr", target: "controlled", name: "value", value: "server-reset" },
      { op: "attr", target: "flag", name: "checked", value: "" },
      { op: "text", target: "ignored", value: "overwritten" },
      { op: "text", target: "ignored-kids", value: "overwritten" },
      { op: "attr", target: "ignored-kids", name: "data-ok", value: "yes" },
      { op: "move", target: "one", parent: "list", before: "" },
      { op: "insert", target: "list", before: "one", html: '<li id="three">3</li>' },
      { op: "append", target: "list", html: '<li id="four">4</li>' },
      { op: "stream_append", target: "feed", id: "f1", html: '<li id="f1">1</li>', limit: 2 },
      { op: "stream_append", target: "feed", id: "f2", html: '<li id="f2">2</li>', limit: 2 },
      { op: "stream_append", target: "feed", id: "f3", html: '<li id="f3">3</li>', limit: 2 },
    ],
  })
  await page.waitForSelector("#four")
  assert.deepEqual(await page.locator("#list li").evaluateAll(nodes => nodes.map(n => n.id)), ["two", "three", "one", "four"])
  assert.equal(await original.evaluate(node => node === document.activeElement), true)
  assert.deepEqual(await field.evaluate((node: HTMLInputElement) => [node.selectionStart, node.selectionEnd]), [1, 3])
  assert.equal(await page.innerHTML("#count"), "&lt;b&gt;2&lt;/b&gt;")
  assert.equal(await page.locator("#controlled").inputValue(), "server-reset")
  assert.equal(await page.locator("#flag").isChecked(), true)
  assert.equal(await page.textContent("#ignored"), "client-owned")
  assert.equal(await page.innerHTML("#ignored-kids"), "<b>client-child</b>")
  assert.equal(await page.getAttribute("#ignored-kids", "data-ok"), "yes")
  assert.deepEqual(await page.locator("#feed li").evaluateAll(nodes => nodes.map(n => n.id)), ["f2", "f3"])

  // Stream insert with negative limit, delete and reset
  push({
    version: 3,
    ops: [
      { op: "remove_attr", target: "count", name: "title" },
      { op: "remove_attr", target: "flag", name: "checked" },
      { op: "replace", target: "four", html: '<li id="four">four</li>' },
      { op: "remove", target: "three" },
      { op: "stream_insert", target: "feed", id: "f0", html: '<li id="f0">0</li>', limit: -2 },
    ],
  })
  await page.waitForSelector("#f0")
  assert.equal(await page.locator("#flag").isChecked(), false)
  assert.deepEqual(await page.locator("#feed li").evaluateAll(nodes => nodes.map(n => n.id)), ["f0", "f2"])

  // 2. Rollback & resync on failed batch and version gap
  push(reset(2))
  push({ version: 4, ops: [{ op: "remove", target: "one" }, { op: "remove", target: "missing" }] })
  await until(() => sent.length === 1)
  assert.equal(JSON.parse(sent[0]).event, "reset")
  assert.equal(await original.evaluate(node => node === document.activeElement), true)
  assert.equal(await page.getAttribute("#count", "title"), null)
  assert.equal(await page.textContent("#four"), "four")

  push(reset(5))
  push({ version: 7, ops: [] })
  await until(() => sent.length === 2)
  assert.equal(JSON.parse(sent[1]).event, "reset")
  push(reset(8))

  // 3. ACK + Loading + w-disable-with + Commands (push_patch, push_event, redirect)
  await page.click("#inc-btn")
  await until(() => sent.length === 3)
  const incMsg = JSON.parse(sent[2])
  assert.deepEqual({ event: incMsg.event, params: incMsg.params }, { event: "inc", params: { id: "7" } })
  assert.equal(typeof incMsg.ref, "number")
  assert.equal(await page.textContent("#inc-btn"), "Adding...")
  assert.equal(await page.locator("#inc-btn").isDisabled(), true)
  assert.equal(await page.getAttribute("#inc-btn", "aria-busy"), "true")

  push({
    op: "ack",
    ack: incMsg.ref,
    commands: [
      { cmd: "push_patch", url: "/rooms/1?filter=alice" },
      { cmd: "push_event", name: "toast", detail: { msg: "saved" } },
      { cmd: "redirect", url: "https://example.com/done" },
    ],
  })
  await page.waitForFunction(() => document.getElementById("inc-btn")?.textContent === "Add")
  assert.equal(await page.locator("#inc-btn").isDisabled(), false)
  assert.equal(await page.getAttribute("#inc-btn", "aria-busy"), null)
  assert.equal(await page.evaluate(() => location.pathname + location.search), "/rooms/1?filter=alice")
  assert.deepEqual(await page.evaluate(() => (window as any).__events), [["toast", { msg: "saved" }]])
  assert.deepEqual(await page.evaluate(() => (window as any).__navs), ["https://example.com/done"])
  assert.ok((await page.evaluate(() => (window as any).__hookLog)).includes("toast:saved"))

  // 4. Multi-value form submission
  await page.click("#multi-form button")
  await until(() => sent.length === 4)
  const formMsg = JSON.parse(sent[3])
  assert.deepEqual(formMsg.params, { tags: ["a", "b"] })
  push({ op: "ack", ack: formMsg.ref })

  // 5. Debounced w-input and w-keydown with w-key filter
  await page.locator("#search").fill("a")
  await page.locator("#search").fill("ab")
  await page.locator("#search").fill("abc")
  await until(() => sent.length === 5)
  assert.deepEqual(JSON.parse(sent[4]).params, { q: "abc" })

  await page.locator("#key-input").focus()
  await page.keyboard.press("a")
  await page.keyboard.press("Enter")
  await until(() => sent.length === 6)
  assert.equal(JSON.parse(sent[5]).event, "key_press")
  assert.equal(JSON.parse(sent[5]).params.key, "Enter")

  // 6. Reconnect hooks & state transitions
  await sockets[0].close()
  await until(() => sockets.length === 2)
  push(reset(1))
  await page.waitForFunction(() => document.body.getAttribute("data-w-state") === "connected")
  const hookLog: string[] = await page.evaluate(() => (window as any).__hookLog)
  assert.ok(hookLog.includes("disconnected") && hookLog.includes("reconnected"))

  await page.evaluate("live.close()")
  assert.equal(await page.evaluate(() => document.body.getAttribute("data-w-state")), "disconnected")
  console.log("Chrome: P0/P1/Streams DOM, ACK, loading, form sync, debounce, hooks, w-ignore, URL and reconnect passed")
} finally {
  await browser.close()
}
