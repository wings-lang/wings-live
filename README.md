# Wings Live

Server-driven UI for Wings applications. This source package depends on a sibling `wings-web` checkout. It has no HTTP listener and does not require a separate UI service. The browser client is TypeScript; only the compiled JavaScript runs in a browser.

## Build and test

Use the matching Wings compiler and runtime on `PATH`, Node.js 22.18+ and Chrome. Run from this checkout:

```sh
npm ci
npm test
wings check .
wings test examples/counter/render_tests.wings
printf '%s\n' '{"message":"event","args":["{\"event\":\"reset\"}"]}' '{"message":"event","args":["{\"event\":\"inc\"}"]}' | wings run examples/counter
```

`npm run build` type-checks the client and creates `dist/wings-live.js`. Use `WingsLive.connectLive(url)` with the script build or import `connectLive` from `client/live.ts` in an application bundle. Use `CHROME_CHANNEL` to select another installed Playwright Chromium channel. `npm run embed -- entry.ts assets.wings` builds a self-contained app script as `client_script()`; append `--check` to verify it without writing.

## Author a view

Add `live` as a path dependency on this checkout. [Counter](examples/counter/main.wings) demonstrates the render API without a socket. The sibling `wings-examples/examples/rooms-ssr` shows the full transport, form and browser integration.

1. Give each page actor a `View` from `mount(root_id)`. The application owns business state and authorization. Use `handle_event` with a fixed event allowlist and validate the parameters before issuing commands. `reset` is reserved for resynchronization.
2. Declare a `region` with an ordered list of string inputs covering **every** dependency. Unchanged inputs skip its builder. The builder returns `bind_text`, `bind_attr`, `component` or `keyed` bindings. Use `null` to remove an attribute and an empty string to set a boolean attribute. A region's binding order and targets define its structure.
3. Call `render` with a layout identifier, regions, a reset flag and a lazy full renderer. Change the layout ID when static markup changes. Keep `result.view` even for empty payloads. Only send nonempty payloads. The first render, explicit reset, changed structure or more than 128 operations sends a snapshot. The snapshot must contain the root and all regions in their current state. It must match the incremental rendering of the same state.
4. Use stable, document-unique IDs. Each `Row` owns one root element with that ID. A keyed container owns its ordered children; don't also bind a parent that replaces those children. The server caches dynamic bindings, including current row fragments, not a full page DOM. Changed lists are traversed; unchanged keys with identical content keep their browser nodes.
5. Wire an `Outbox` to one producer and one consumer. Call `attach(view_pid)` once, `publish` in render order, and keep only one `next_patch` request outstanding. `receive` decodes a bounded WebSocket input buffer and returns ordered text events, control replies and an incomplete tail. The connection owner handles socket grants, handshake, authentication, write pressure and teardown. Monitor the owner and outbox, release application subscriptions, call `unmount` and stop the view on disconnect.

## Protocol and limits

- `w-click`, `w-submit` and `w-change` send `{event, params}` with string fields, checkbox booleans or `w-value-*` literals. File inputs and duplicate field names fall back to ordinary forms. Call `send` directly for numeric values. `close` removes event listeners and cancels reconnection. Use a stable container **outside** the reset root for `scope`.
- A `reset` provides `{op, target, html, version}`. Other frames carry `{version, ops}` with `text`, `attr`, `remove_attr`, `replace`, `insert`, `append`, `move` and `remove`. An insertion targets the parent; a move names the existing child and `parent`. `before` is a sibling ID, or empty for the end. A version gap or missing target requests a new snapshot. Failed batches roll back before resync. Reconnection starts a new sequence, not an automatic replay of user actions.
- Text uses `textContent`. Attribute names are restricted by `client/dom.ts`; arbitrary URL, script and inline event attributes are not supported. Only emit trusted server-rendered HTML, escaping user values through `@web/html`. Do not use client event names or attributes as authorization.
- An event is limited to 4,096 bytes. The outbox stops at overflow (16 queued frames or 32,760 payload bytes), so the owner can close and the client reconnect instead of silently losing updates. Keep lists paginated and provision enough managed records for the current and next render. The example measures connection plus view RSS, not a per-actor allocation guarantee.
