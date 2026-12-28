---
name: builtin-browser
description: Drive a local Chrome or Edge over the DevTools protocol with owned tabs, stable refs, trusted input and explicit verification.
---

# Built-in Browser

Use this skill whenever a task needs a real page: checking a live site, filling a form,
scraping a listing, verifying copy, or capturing evidence.

## Preconditions

The tools need a DevTools endpoint: start Chrome or Edge with
`--remote-debugging-port=9222`, or set `AGH_BROWSER_CDP_URL` (or pass `endpointUrl` to
`browser_open`). Nothing attaches to your existing tabs; `browser_open` creates a tab this
plugin owns, and `browser_session action=end` closes only those tabs.

## The loop

1. `browser_open` (or `browser_navigate`) with an absolute URL.
2. `browser_snapshot` returns `e1`, `e2`, ... refs plus role, name, href and disabled/checked
   state. Refs survive re-renders and stay bound to the element they were issued for.
3. Act with `browser_click`, `browser_input`, `browser_type`, `browser_key`, `browser_scroll`,
   `browser_select`, `browser_hover`, `browser_drag`. These use trusted CDP input
   (`Input.dispatchMouseEvent`, `Input.insertText`, key events), so framework-controlled
   inputs and trusted-event-only handlers see them.
4. Verify: `browser_assert` for a pass/fail verdict, `browser_wait` for a ready/timeout
   verdict, `browser_get_value` for the field's actual value. A click that changes nothing is
   a finding, not a success.
5. Repeat with a fresh snapshot.

`stale_ref` means the element was detached — take a new snapshot instead of retrying the same
ref. `not_found` means no visible element matched the ref, selector or text.

## Batching

`browser_do` runs an ordered list of `{tool, args}` steps in one call and stops at the first
failure. `browser_code` runs an async JavaScript body inside the page with `ref()`, `snap()`,
`text()` and `wait(ms)` helpers; use it when a task needs several reads in one round trip.
`browser_execute` evaluates a single expression and returns JSON.

## Reading pages

- `browser_content` for HTML or whole-page text.
- `browser_read` for a selector or the body.
- `browser_scrape` for repeated records with chosen attributes.
- `browser_a11y` for the accessibility tree.
- `browser_find` for text or regex matches with context.
- `browser_screenshot` writes a PNG and returns its path.

## Network and console

`browser_network` lists captured responses; `browser_wait_for_response` waits for a URL
pattern; `browser_console` shows console output and uncaught exceptions;
`browser_network_request` issues a same-origin request with cookies from the page.

`browser_web_fetch` and `browser_web_fetch_batch` fetch outside the browser and refuse
loopback, private, link-local, IPv4-mapped IPv6 and control hosts on every redirect hop. The
opt-in is a host setting (`AGH_BROWSER_ALLOW_PRIVATE_NETWORK=1`), not a tool argument, and
control origins stay blocked either way. `browser_fetch_json` runs in the page with the
page's cookies; it is a mutating tool and POST/PUT/PATCH/DELETE need `allowMutation: true`.

## Human takeover

When a challenge, MFA prompt or payment confirmation blocks progress, call
`browser_request_takeover` with the reason, stop automating, and ask the human to finish in
the tab. After they report back, call `browser_handoff` to record the outcome and resume from
a fresh snapshot. Do not loop on a captcha.

## Honesty

If the endpoint is unreachable, the tools return an error result naming the endpoint and the
start command. Report that instead of inventing page content.
