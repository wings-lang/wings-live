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
  await page.route("http://localhost/", route => route.fulfill({
    contentType: "text/html",
    body: '<main id="panel"></main><button w-click="inc" w-value-id="7">Add</button>',
  }))
  await page.goto("http://localhost/")
  await page.addScriptTag({ path: "dist/wings-live.js" })
  await page.evaluate(`window.live = WingsLive.connectLive('ws://localhost/live', { retryMs: 25 })`)
  async function until(condition: () => boolean) {
    const deadline = Date.now() + 5000
    while (!condition()) {
      if (Date.now() > deadline) throw Error(`Timed out: ${sent}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  const push = (message: Message) => sockets.at(-1)!.send(JSON.stringify(message))
  const reset = (version: number): Message => ({ version, op: "reset", target: "panel",
    html: '<main id="panel"><span id="count">0</span><ul id="list"><li id="one"><input id="draft"></li><li id="two">2</li></ul></main>' })
  await until(() => sockets.length === 1)
  push(reset(1))
  const field = page.locator("#draft")
  await field.fill("draft")
  await field.evaluate((node: HTMLInputElement) => node.setSelectionRange(1, 3))
  const original = await field.elementHandle()
  assert.ok(original)
  push({ version: 2, ops: [
    { op: "text", target: "count", value: "<b>2</b>" },
    { op: "attr", target: "count", name: "title", value: "updated" },
    { op: "move", target: "one", parent: "list", before: "" },
    { op: "insert", target: "list", before: "one", html: '<li id="three">3</li>' },
    { op: "append", target: "list", html: '<li id="four">4</li>' },
  ] })
  await page.waitForSelector("#four")
  assert.deepEqual(await page.locator("li").evaluateAll(nodes => nodes.map(node => node.id)), ["two", "three", "one", "four"])
  assert.equal(await original.evaluate(node => node === document.activeElement), true)
  assert.deepEqual(await field.evaluate((node: HTMLInputElement) => [node.selectionStart, node.selectionEnd]), [1, 3])
  assert.equal(await page.innerHTML("#count"), "&lt;b&gt;2&lt;/b&gt;")
  push({ version: 3, ops: [
    { op: "remove_attr", target: "count", name: "title" },
    { op: "replace", target: "four", html: '<li id="four">four</li>' },
    { op: "remove", target: "three" },
  ] })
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
  await sockets[0].close()
  await until(() => sockets.length === 2)
  push(reset(1))
  await page.click("button")
  await until(() => sent.length === 3)
  assert.deepEqual(JSON.parse(sent[2]), { event: "inc", params: { id: "7" } })
  assert.equal(await field.inputValue(), "draft")
  await page.evaluate("live.close()")
  console.log("Chrome: DOM, focus, rollback, resync, events and reconnect passed")
} finally {
  await browser.close()
}
