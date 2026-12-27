import assert from "node:assert/strict"
import { chromium } from "playwright-core"

const base = new URL(process.argv[2])
assert.equal(base.hostname, "127.0.0.1")
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? "chrome" })
try {
  const context = await browser.newContext()
  context.setDefaultTimeout(5000)
  await context.addCookies([{ name: "wings_sid", value: "demo-alice", url: base.origin }])
  const first = await context.newPage()
  const second = await context.newPage()
  const errors: Error[] = []
  const events = new Set<string>()
  for (const page of [first, second]) {
    page.on("pageerror", error => errors.push(error))
    page.on("websocket", socket => socket.on("framesent", frame => {
      const parsed = JSON.parse(String(frame.payload))
      if (parsed.event) events.add(parsed.event)
    }))
    await page.goto(new URL("/rooms/1?mode=live", base).href)
    await page.locator("#clear-filter").waitFor()
    await page.evaluate(() => { (window as any).__liveDocToken = "alive" })
    assert.equal(await page.evaluate(() => document.body.getAttribute("data-w-state")), "connected")
  }
  const draft = first.locator("input[name=display_name]")
  await draft.fill("local draft")
  await draft.evaluate((field: HTMLInputElement) => field.setSelectionRange(1, 4))
  const bob = await first.locator("#member-2").elementHandle()
  assert.ok(bob)
  await second.locator("#join-form button").click()
  await first.locator("#member-1").waitFor()
  assert.equal(await draft.inputValue(), "local draft")
  assert.deepEqual(await draft.evaluate((field: HTMLInputElement) => [field.selectionStart, field.selectionEnd]), [1, 4])
  assert.equal(await bob.evaluate(node => node.isConnected), true)
  assert.equal(await first.locator("#member-count").innerText(), "Members (2/32)")
  const filter = first.locator("#filter-form input")
  await filter.fill("Bob")
  await filter.blur()
  await first.locator("#member-1").waitFor({ state: "detached" })
  assert.equal(new URL(first.url()).searchParams.get("filter"), "Bob")
  await second.locator("#member-1").waitFor()
  await first.locator("#clear-filter").click()
  await first.locator("#member-1").waitFor()
  assert.equal(new URL(first.url()).searchParams.get("filter"), null)
  await second.locator("#leave-form button").click()
  await first.locator("#member-1").waitFor({ state: "detached" })
  assert.equal(await bob.evaluate(node => node.isConnected), true)
  assert.equal(await first.evaluate(() => (window as any).__liveDocToken), "alive")
  assert.equal(await second.evaluate(() => (window as any).__liveDocToken), "alive")
  assert.deepEqual(events, new Set(["join", "leave", "set_filter", "clear_filter"]))
  await second.close()
  await first.locator("#join-form button").click()
  await first.locator("#member-1").waitFor()
  assert.equal(await first.locator("#member-1").innerText(), "local draft (1)")
  assert.deepEqual(errors, [])
  await first.close()
  const fragments = await context.newPage()
  const filtered = new URL("/rooms/1?filter=Bob", base).href
  await fragments.goto(filtered)
  await fragments.locator("#leave-form button").click()
  await fragments.getByText("Left room", { exact: true }).waitFor()
  assert.equal(await fragments.locator("#member-count").innerText(), "Members (1/32)")
  await fragments.locator("#join-form button").click()
  await fragments.getByText("Joined room", { exact: true }).waitFor()
  assert.equal(fragments.url(), filtered)
  assert.equal(await fragments.locator("#member-count").innerText(), "Members (2/32)")
  assert.equal(await fragments.locator("#room-members").innerText(), "Bob (2)")
  await fragments.close()
  const snapshot = await context.newPage()
  await snapshot.route("**/rooms/1/events", route => route.fulfill({
    contentType: "text/event-stream",
    body: [[10, 4], [10, 3], [11, 1], [10, 7]].map(([instance, version]) =>
      `event: members\ndata: <ul id="room-members" data-room-instance="${instance}" data-room-version="${version}" data-total="3" data-capacity="32"><li>${instance}:${version}</li></ul>\n\n`
    ).join(""),
  }))
  await snapshot.goto(new URL("/rooms/1", base).href)
  await snapshot.getByText("11:1", { exact: true }).waitFor()
  await snapshot.route("**/rooms/1/leave", route => route.fulfill({
    headers: { "X-Room-Status": "left", "X-Room-Instance": "10", "X-Room-Version": "8" },
    contentType: "text/html",
    body: '<ul id="room-members" data-room-instance="10" data-room-version="8" data-total="1" data-capacity="32"><li>stale</li></ul>',
  }))
  await snapshot.locator("#leave-form button").click()
  await snapshot.locator('#room-status[aria-busy="false"]').waitFor({ state: "attached" })
  assert.equal(await snapshot.locator("#room-members").innerText(), "11:1")
  assert.equal(await snapshot.locator("#member-count").innerText(), "Members (3/32)")
  assert.equal(await snapshot.locator("#room-status").innerText(), "")
  console.log("Rooms Chrome: two tabs, filters, membership, drafts and SSE/fragment version guards passed")
} finally {
  await browser.close()
}
