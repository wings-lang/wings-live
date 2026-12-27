# Wings Live

Server-driven UI for Wings applications. This source package depends on a sibling `wings-web` checkout. It has no HTTP listener and does not require a separate UI service. The browser client is TypeScript; only the compiled JavaScript runs in a browser.

## Build and test

Use the matching Wings compiler and runtime on `PATH`, Node.js 22.18+ and Chrome. Run from this checkout:

```sh
npm ci
npm test
wings check .
wings test examples/counter/render_tests.wings
wings test examples/counter/protocol_tests.wings
printf '%s\n' '{"message":"event","args":["{\"event\":\"reset\"}"]}' '{"message":"event","args":["{\"event\":\"inc\"}"]}' | wings run examples/counter
```

`npm run build` type-checks the client and creates `dist/wings-live.js`. Use `WingsLive.connectLive(url)` with the script build or import `connectLive` from `client/live.ts` in an application bundle. Use `CHROME_CHANNEL` to select another installed Playwright Chromium channel. `npm run embed -- entry.ts assets.wings` builds a self-contained app script as `client_script()`; append `--check` to verify it without writing.

## Author a view

Add `live` as a path dependency on this checkout. [Counter](examples/counter/main.wings) demonstrates the render API without a socket. The sibling `wings-examples/examples/rooms-ssr` shows the full transport, form and browser integration.

1. Give each page actor a `View` from `mount(root_id)` (or `mount_with(root_id, max_ops, max_snapshot_bytes, verify_dependencies)`). The application owns business state and authorization. Use `handle_event` / `handle_event_with` with a fixed event allowlist and validate parameters before issuing commands. `reset` is reserved for resynchronization. Client events carry a numeric `ref`; pass `event.ack_ref` to `render_with` / `render_sections` to acknowledge completion and clear pending UI state.
2. Declare a `region` with an ordered list of string inputs covering **every** dependency. Unchanged inputs skip its builder (unless `verify_dependencies` is enabled to fail fast on undeclared dependency drift). The builder returns `bind_text`, `bind_attr`, `component` or `keyed` bindings. Use `null` to remove an attribute and an empty string to set a boolean attribute. Use `region_with_fallback` for local structural replacement without a full root reset, or `section` + `render_sections` for single-source snapshot and diff rendering.
3. Call `render` / `render_with` / `render_sections` with a layout identifier, regions, a reset flag and a lazy full renderer. Change the layout ID when static markup changes. Keep `result.view` even for empty payloads, and check `result.oversized` to guard against snapshots exceeding `max_snapshot_bytes`. Only send nonempty payloads. Attach navigation or custom client commands (`push_patch`, `replace_patch`, `redirect`, `push_event`) and uncached `stream_append` / `stream_insert` / `stream_delete` / `stream_reset` operations when needed. Inspect `view_stats(view)` and `Outbox.stats()` for runtime observability.
4. Use stable, document-unique IDs. Each `Row` owns one root element with that ID. A keyed container owns its ordered children; don't also bind a parent that replaces those children. The server caches dynamic bindings, including current row fragments, not a full page DOM. Changed lists are traversed; unchanged keys with identical content keep their browser nodes. For append-only feeds, use `stream_*` operations so rows are not retained on the server heap.
5. Wire an `Outbox` to one producer and one consumer. Call `attach(view_pid)` once (optionally `configure(max_frames, max_bytes)`), `publish` in render order, and keep only one `next_patch` request outstanding. `receive_with` decodes bounded single and fragmented WebSocket client frames, responds to application `{"op":"ping"}` heartbeats, and returns ordered text events, control replies and continuation state. Use `ping_frame()` on idle timeouts for server-initiated keepalives. The connection owner handles socket grants, handshake, authentication, write pressure and teardown. Monitor the owner and outbox, release application subscriptions, call `unmount` and stop the view on disconnect.

## Protocol and limits

- `w-click`, `w-submit`, `w-change`, `w-input`, `w-keydown` (with optional `w-key` filter), `w-focus` and `w-blur` send `{event, params, ref}` with string fields, multi-value arrays (repeated checkbox/form keys or `select[multiple]`), checkbox booleans or `w-value-*` literals. Use `w-debounce="ms"` (or `"blur"`) and `w-throttle="ms"` to rate-limit events, and `w-disable-with="..."` for automatic button disable/label swap while `data-w-pending` / `aria-busy="true"` are active until the matching `ack` arrives. File inputs fall back to ordinary forms. Call `send` / `sendWithRef` directly for numeric values. `close` removes event listeners, destroys hooks and cancels reconnection. Use a stable container **outside** the reset root for `scope`.
- Connection state (`connecting`, `connected`, `reconnecting`, `disconnected`) is reflected on `scope` via `data-w-state` and reported to `onStateChange`. Client heartbeats (`heartbeatMs` / `heartbeatTimeoutMs`) detect half-open connections. `w-ignore` (or `w-ignore="children"`) protects client-owned DOM subtrees from server patches, and `w-hook="name"` wires `mounted` / `beforeUpdate` / `updated` / `destroyed` / `disconnected` / `reconnected` lifecycle callbacks.
- A `reset` provides `{op, target, html, version}`. No-op acknowledgments use `{op: "ack", ack, commands?}`. Other frames carry `{version, ops, ack?, commands?}` with `text`, `attr`, `remove_attr`, `replace`, `insert`, `append`, `move`, `remove`, `stream_append`, `stream_insert`, `stream_delete` and `stream_reset`. Attribute updates synchronize live DOM properties for `value`, `checked` and `selected`. Commands support `push_patch`, `replace_patch`, `redirect` and `push_event`, while browser `popstate` emits `navigate`. A version gap, oversized message or missing target requests a new snapshot. Failed batches roll back before resync. Reconnection starts a new sequence, not an automatic replay of user actions.
- Text uses `textContent`. Attribute names are restricted by `client/dom.ts`; arbitrary URL, script and inline event attributes are not supported. Only emit trusted server-rendered HTML, escaping user values through `@web/html`. Do not use client event names or attributes as authorization.
- Default limits are 4,096 bytes per event, 128 ops per batch, 65,536 bytes per server snapshot, 262,144 bytes per client incoming frame, and 16 queued frames / 32,760 bytes in `Outbox`, all configurable via `mount_with`, `handle_event_with`, `receive_with`, `Outbox.configure` and `connectLive` options. Keep lists paginated or use streams, and provision enough managed records for the current and next render.
