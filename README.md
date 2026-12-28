# Built-in Browser

An AGH plugin that drives a local Chrome or Edge through the DevTools protocol. It registers
60 browser tools plus a skill, with no native module and no bundled browser: Node's global
`fetch` and `WebSocket` are enough.

## Versioning and provenance

This is an independent AGH community package (`agh-builtin-browser`, MIT), not a re-tag of
the upstream npm release. The upstream built-in-browser package is a prerelease
(`2.0.0-alpha.1`), and the community index accepts stable `X.Y.Z` only, so this port starts
its own release line at `0.1.0` rather than stripping prerelease metadata or claiming a
`2.0.0` that upstream never published. The source snapshot, its version and its digest stay
recorded in the task metadata next to this candidate; the tool surface and code here are a
separate implementation for the AGH plugin API.

## Setup

Start a browser with a DevTools port:

```sh
google-chrome --remote-debugging-port=9222
# or: microsoft-edge --remote-debugging-port=9222
```

Point the plugin elsewhere with `AGH_BROWSER_CDP_URL` (or `BROWSER_CDP_URL`), or pass
`endpointUrl` to `browser_open` / `browser_doctor`. `browser_doctor` reports the endpoint,
browser version, reachable page targets and the tab this plugin owns.

## Behaviour worth knowing

- **Owned tabs.** `browser_open` creates a tab and records it. No tool adopts a tab the user
  already had open: `browser_tabs` lists, switches and closes only owned tabs, and
  `browser_session action=end` closes only tabs this plugin created. Repeated opens keep
  earlier owned tabs tracked.
- **Workspace confinement.** `browser_file_grant`, `browser_upload` and `browser_screenshot`
  resolve real paths and refuse anything outside the task workspace (`AGH_WORKSPACE`, else the
  process working directory); grants report a name, MIME type and size, never the host path.
  `file:` URLs are never opened, so the plugin adds no local-file read path.
- **Stable refs.** `browser_snapshot` issues `e1`, `e2`, ... refs bound to element identity in
  the page. A detached element answers `stale_ref` instead of silently clicking whatever now
  occupies that index.
- **Trusted input.** Clicks and typing go through `Input.dispatchMouseEvent`,
  `Input.insertText` and key events, not `el.click()` or direct value assignment.
- **Verified effects.** Action tools return a fresh snapshot; `browser_assert`,
  `browser_wait` and `browser_get_value` return explicit verdicts.
- **Private-network guard.** `browser_web_fetch` and `browser_web_fetch_batch` refuse loopback,
  RFC1918, IPv6 unique-local, IPv4-mapped IPv6, NAT64, link-local, metadata and control hosts on
  every redirect hop. The opt-in is a host decision (`AGH_BROWSER_ALLOW_PRIVATE_NETWORK=1`), not
  a model argument, and control origins stay blocked either way. `browser_fetch_json` runs in
  the page, so it is registered as a mutating tool and requires `allowMutation: true` for
  POST/PUT/PATCH/DELETE.
- **Restrictions never trap a task.** `browser_restrict` limits mutating tools only; read-only
  observation plus `browser_restrict`, `browser_reset`, `browser_help`, `browser_state` and
  `browser_session` stay reachable. Reset and open never lift an allow-list: only
  `browser_restrict` changes it, and reset keeps owned tabs tracked unless `closeTabs` is set.
- **Errors are results.** Failures return `isError: true` with a readable message, including
  the endpoint and the command that starts a browser.

## Tool families

Open/navigate/snapshot/read/content/scrape/screenshot/a11y/find/state/wait/tabs/history/
visited/replay/session/reset/assert/help/doctor/challenge/login-status/checkout-evidence/
data-sources; click/hover/input/type/key/scroll/select/get-value/pointer/drag/upload/
file-grant/dialog/download/restrict/shortcuts/takeover/handoff; console/network/
network-request/wait-for-response/web-fetch/web-fetch-batch/fetch-json; do/code/execute;
reference-capture/list/reveal; task-start/status/steer/question/stop.

## Limitations

- Frames are not walked: refs and reads cover the main frame only.
- `browser_code` and `browser_execute` run in the page, so page CSP does not apply but the
  page origin and its session do.
- Task tools start a real background worker in the attached tab: the code body runs as a
  persistent async function with `step()`, `ask()` and `note()` helpers, and
  status/steer/question/stop control it across calls. A navigation or closed tab ends the worker.
- `browser_download` fetches an http(s) URL to a `savePath` inside the download directory
  (`AGH_BROWSER_DOWNLOAD_DIR`, else `<workspace>/downloads`), refuses an existing file, and
  returns path, bytes and sha256 so the download is verifiable evidence.

## License

MIT, matching the upstream source package.
