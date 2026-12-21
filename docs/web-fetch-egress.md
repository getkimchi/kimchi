# web_fetch network policy

`web_fetch` only reaches public internet addresses by default. It does not
reach loopback, private networks, link-local addresses or cloud metadata
services. One setting lets the user allow private networks. Link-local,
cloud metadata and NAT64 local-use addresses stay blocked even then.

The code lives in `src/extensions/web-fetch/egress/`. Every outbound
connection of `web_fetch` goes through `dial()` in `egress/dialer.ts`. Both the
plain HTTP path and the browser path use it. Keep it that way when you extend
the tool: a new network path that does not call the dialer skips the policy.

## Address classes

The rules are in `egress/policy.ts`. An address is allowed when `ipaddr.js`
classes it as `unicast`. A public IPv6 address must also be inside
`2000::/3`. `egress/__fixtures__/address-table.ts` lists many concrete
examples. Policy, dialer and parity tests all run against that table.

| Class | Examples | Default | With opt-in | Reason in the message |
| --- | --- | --- | --- | --- |
| Public unicast | `93.184.215.14`, `2606:4700::1111` | allowed | allowed | |
| Loopback | `127.0.0.1`, `127.1`, `2130706433`, `::1` | blocked | allowed | `loopback` |
| Private (RFC 1918, IPv6 ULA) | `10.0.0.5`, `172.16.0.1`, `192.168.1.1`, `fd12::1` | blocked | allowed | `private network` |
| Carrier-grade NAT | `100.64.0.1` | blocked | allowed | `carrier-grade NAT` |
| Local hostnames | `localhost`, `*.localhost`, `localhost.localdomain`, `*.local` | blocked | allowed | `local hostname` |
| Internal hostnames | `*.internal` | blocked | allowed | `internal hostname` |
| Link-local | `169.254.169.254`, `fe80::1` | blocked | **blocked** | `link-local / cloud metadata` |
| Cloud metadata hostname | `metadata.google.internal` | blocked | **blocked** | `cloud metadata` |
| Cloud metadata address | `fd00:ec2::254`, `100.100.100.200`, `168.63.129.16` | blocked | **blocked** | `cloud metadata` |
| Unspecified | `0.0.0.0`, `0`, `::` | blocked | blocked | `unspecified address` |
| Multicast, broadcast | `224.0.0.1`, `255.255.255.255` | blocked | blocked | `multicast`, `broadcast` |
| Reserved and special purpose | `198.18.0.1`, `192.0.0.1`, `fec0::1`, `2001::1`, `100::1`, IPv6 outside `2000::/3` | blocked | blocked | `reserved address` |
| NAT64 local-use | `64:ff9b:1::/48`, any address in it | blocked | **blocked** | `NAT64 local-use address` |

Some IPv6 forms carry an IPv4 address. They are judged by that IPv4 address,
because it is the real destination:

- IPv4-mapped (`::ffff:10.0.0.5`) is the same as `10.0.0.5`.
- NAT64 (`64:ff9b::/96`, RFC 6052) and 6to4 (`2002::/16`) addresses are
  judged by the IPv4 address inside them. So `64:ff9b::a9fe:a9fe` is
  link-local, and `2002:5db8:d70e::` is public.
- NAT64 local-use (`64:ff9b:1::/48`, RFC 8215) addresses are always blocked,
  even with the opt-in. RFC 8215 lets operators use longer prefixes inside
  this /48, so the IPv4 position is unknown and no decoding is safe.
- Deprecated IPv4-compatible addresses (`::8.8.8.8`) are outside `2000::/3`,
  so they are blocked as reserved.

Hostname rules run before DNS. They give an early, clear error. They are not
the main guard: the address check after DNS catches the same targets.

### NAT64 and DNS64 networks

On an IPv6-only network with DNS64, every IPv4-only site resolves to an
address in `64:ff9b::/96`. Because kimchi judges these addresses by the
IPv4 address inside, public sites work as usual on such networks. A DNS64
answer that carries a private or link-local IPv4 address is blocked like the
IPv4 address itself.

## Allowing private networks

Some users run a dev server on `localhost` or read docs from an intranet. For
them, there is one opt-in:

```bash
kimchi config set webFetch.allowPrivateNetworks true    # turn on
kimchi config set webFetch.allowPrivateNetworks false   # turn off
kimchi config get webFetch.allowPrivateNetworks         # check
```

`get` prints `off (default)`, `on (from global config)` or
`off (from global config)`.

What the opt-in unlocks: loopback, RFC 1918 private ranges, carrier-grade NAT
(`100.64.0.0/10`, except the metadata address below), IPv6 unique local
addresses (`fc00::/7`), and the `localhost`, `*.localhost`, `*.local` and
`*.internal` hostname rules.

What it never unlocks: link-local (`169.254.0.0/16`, `fe80::/10`, and their
IPv4-mapped, NAT64 and 6to4 forms), the NAT64 local-use prefix
`64:ff9b:1::/48`, `metadata.google.internal`, the AWS IPv6 metadata address
`fd00:ec2::254`, the Alibaba Cloud metadata address `100.100.100.200`, and the
Azure WireServer address `168.63.129.16`. The last three count in every
encoding, including IPv4-mapped, NAT64 and 6to4 forms. `168.63.129.16` is in a
public range, but it only answers inside Azure VMs, so it is blocked by
default too. On a cloud VM or a CI runner these addresses lead to the
instance metadata service. A user who only wants a local dev server must not
open that service too.
Unspecified, multicast, broadcast and reserved addresses also stay blocked,
because they are never a useful target.

### Global config only

The setting is read only from the global config (`~/.config/kimchi/config.json`,
key `webFetch.allowPrivateNetworks`). A value in a project
`.kimchi/config.json` is ignored. `kimchi config get` and `kimchi config set`
for this key print a warning when the project config in the current folder
sets it, so the user knows why that value has no effect. A cloned repository must
not be able to lower this policy, even after the user trusts the project
folder (see [project-trust.md](project-trust.md)).

The value is read on every fetch, so a change applies without a restart. The
`web_fetch` cache key includes the policy (`cache.ts`). A page fetched while
the opt-in was on is not served from the cache after it is turned off.

## Block messages

A blocked fetch returns a normal tool result whose text starts with
`Error: `, like every other failed fetch. The result is not marked as a tool
error. The model and the user see the same text. The TUI shows the first line
in red under the tool call, and the full text after ctrl+o. The hint names the
command for the user, and tells the model not to run it. A fetched page could
try to make the model lower the policy. When the opt-in would help:

```
Error: Blocked: "intranet.example.com" resolves to 10.0.0.5 (private network).
web_fetch only reaches public internet addresses. The user can allow private networks with `kimchi config set webFetch.allowPrivateNetworks true`. Ask the user. Do not change this setting yourself.
```

When the address stays blocked with the opt-in, the hint is different:

```
Error: Blocked: 169.254.169.254 (link-local / cloud metadata).
web_fetch never reaches this address.
```

Other forms:

- A hostname rule without DNS: `Blocked: "localhost" (local hostname).`
- A blocked redirect hop: `redirect to "<url>" blocked: "<host>" resolves to ...`
- A blocked navigation started by a page script after load: the same
  redirect form.
- A script navigation to an error page:
  `HTTP 404 Not Found fetching "<url>" (the page navigated to "<target>")`
- A script navigation that did not load and has no block:
  `Network error fetching "<url>": the page navigated to "<target>", which did not load`

The text comes from `formatBlockedMessage()` in `egress/errors.ts`.

What to do:

- If the message shows the opt-in hint and you trust the target, run the
  `kimchi config set` command above. Turn it off again when you are done.
- If the message says `web_fetch never reaches this address`, no setting
  changes that. `web_fetch` is not the right tool for this target.
- If a public site is blocked, check what its name resolves to on your
  machine. A local DNS server or VPN may return a private address for it.
  With an upstream proxy, also see [Upstream proxy](#upstream-proxy).

## How a connection is checked

### DNS pinning

For a direct connection, `dial()`:

1. Checks a literal IP host, or applies the hostname rules.
2. Resolves the name and checks every answer. If any answer is blocked, the
   whole fetch is blocked, even when other answers are public.
3. Connects to one of the checked IP addresses, never to the name. The
   addresses race in the style of RFC 8305 (Happy Eyeballs): families
   alternate, starting with the first answer's family, and the next address
   starts after 250 ms or at once when an attempt fails. The first socket
   that connects wins. A broken IPv6 path costs about 250 ms, not the whole
   timeout. The race uses only `node:net` and timers, because Bun ignores
   Node's `autoSelectFamily`.

The socket goes to the address that was checked, so a second DNS answer
cannot change the destination. For https, TLS runs over that socket with the
original server name, so certificate checks do not change.

A DNS failure is reported as a DNS error, not as a block. The native HTTP
client retries a temporary resolver failure (`EAI_AGAIN`) like a network
error. It does not retry `ENOTFOUND`, because that answer is final.

### Redirects

The HTTP client (`egress/http-client.ts`) follows redirects by hand:

- At most 10 redirects. More gives `Too many redirects`.
- Only `http:` and `https:` targets. Any other scheme is an error.
- An `https:` to `http:` hop is rejected immediately after resolving the
  redirect, before the next DNS lookup, dial or HTTP request. This applies
  to every hop, including an `http:` → `https:` → `http:` chain. An explicit
  initial http URL, upgrades and https-to-https redirects remain allowed.
- Every other hop goes through `dial()` again, so every hop is checked.
- `Authorization` and `Cookie` headers are dropped when a hop changes origin.
- Requests send `User-Agent: kimchi/<version>` unless the caller sets one.
  Some sites refuse requests without a User-Agent.

## Browser path

When Playwright is installed, `web_fetch` renders pages in headless Chromium.
Chromium does not connect to the network itself. It goes through a small
proxy that kimchi runs in process (`egress/proxy.ts`):

- The proxy listens on `127.0.0.1` on a random port. It starts with the
  browser and stops when the browser closes.
- Every page gets its own browser context with its own random proxy
  credentials. The credentials are bound to the policy of that one fetch,
  and they stop working when the page closes. A request without valid
  credentials gets `407`. Other local programs cannot use the proxy.
- The proxy opens every upstream connection with `dial()`, so the same
  policy and DNS pinning apply. https and WebSocket traffic use `CONNECT`.
  Plain http uses absolute-form requests. Other upgrade requests get `403`.
- Chromium starts with flags that keep it on the proxy
  (`browser-pool.ts`, `buildChromiumLaunchOptions`):
  - `--proxy-bypass-list=<-loopback>`: loopback also goes through the proxy.
  - `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1`: Chromium
    cannot resolve names itself.
  - `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`: no WebRTC
    UDP outside the proxy.
  - `--disable-quic`: no HTTP/3 over UDP, which a proxy cannot carry.
- Each page context also sets the proxy bypass list to `<-loopback>`
  itself. Playwright adds this rule on its own, but it skips it when
  `PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK` is set. Without the
  rule, Chromium would reach loopback addresses without the proxy.
- Service workers are blocked in each context.

Before navigation, `https-downgrade-guard.ts` attaches a per-page Chromium
protocol (`CDP`) guard. Request-stage `Fetch` interception tracks the scheme
of each redirect predecessor and frame and rejects an https-to-http main
navigation or subresource before Chromium hands the target to the local
proxy. This covers redirect chains, later script navigations and frames in
the same page target. A rejected subresource does not fail the whole page.
Explicit initial http navigation and https-to-https navigation remain
allowed. If an initial HTTP page upgrades to HTTPS, a later script navigation
back to HTTP is still blocked by that HTTPS provenance.

Popup and shared-worker targets are a residual limitation: the page-session
scheme guard does not attach to their internal requests. Their traffic still
passes through the authenticated egress proxy and its destination-address policy, but full redirect-scheme
provenance is not claimed for those separate targets. Closing a paused target
is not a pre-network barrier and is not treated as a fix.

### Response size

The native client rejects a declared `Content-Length` above 5 MiB before
reading the body, then counts bytes after gzip, deflate or Brotli decoding
and destroys the response if the decoded total crosses the same limit.

The browser's CDP guard applies that budget to each main-document network
response. Response-stage `Fetch` interception rejects an oversized declared
`Content-Length` before body delivery. As in the native client, that header
is compared as-is, so a compressed response whose encoded length alone
exceeds 5 MiB is rejected even if it would decode smaller (conservative at
the boundary). A main-document request that lacks a Network request ID is
failed closed, since decoded-byte accounting could not be keyed. For
unknown-length, chunked and compressed responses,
`Network.dataReceived.dataLength` counts decoded chunks as they arrive.
Crossing the budget records a `too_large` result and stops loading
before `response.body()`, `page.textContent()` or `page.content()` can return
the document. This works for plain HTTP and for HTTPS inside an opaque
`CONNECT` tunnel; TLS ciphertext and compressed wire length are not mistaken
for decoded size. Each later main navigation gets a fresh budget, while
subresources do not consume the main document's budget. A redirect status
with no `Location` header is rendered by Chromium as the final document, so
its body and declared length are counted like any other main document. A
`Location` that is malformed or not http(s) makes Chromium fail the
navigation (for example `net::ERR_INVALID_REDIRECT`); the guard still counts
those bytes conservatively instead of excluding them.

CDP notifications can be coalesced, so a sender or socket may carry some
additional data beyond the logical limit before the abort takes effect. The
bound is enforced while the response streams, not as an exact wire-byte cut
at 5 MiB. A small script can also generate a large DOM without a large
network response; the existing final serialized HTML/text checks reject
that output, but cannot prevent the browser from creating such a DOM first.
A main document served from Chromium's cache emits no
`Network.dataReceived`, so streaming enforcement does not apply there; the
declared-length check and the final serialized HTML/text caps still do.

Unit tests pin the launch and context options. If you remove one, a test
fails.

When a request is blocked, the proxy records the block on the page's own
registration (its proxy credentials), one entry per host. When the main
navigation fails, the page fetcher reads only its own page's blocks and
returns the same block message as the HTTP path. Concurrent fetches never see
each other's blocks, and the blocks are dropped when the page closes.
A page records at most 256 blocked hosts. When the limit is reached, new
hosts are not recorded, but hosts already recorded still update. The
navigation's own block comes first, so blocked subresources cannot push it
out.

A dial can also fail without a block: DNS finds no address, the connection
is refused, or it is reset. Chromium then sees only a bare `502` or a failed
tunnel, which would read like an error from the site. So the proxy records
the kind of failure per host, with the same 256-host limit, and the page
fetcher returns the same message as the HTTP path (`DNS error: …`,
`Connection refused: …`, `Connection reset …`) for the requested URL. A
later dial to the host that connects drops the record, so a `502` that the
site itself sends stays an HTTP error. Other dial errors stay a `502`
without a record. A block or a proxy setting error for the same host wins
over a recorded failure.

Page scripts can also move the main frame after the page loads, for example
`location = "http://10.0.0.5/"`. After the network goes idle, the page
fetcher looks at the last main-frame navigation that started after the
initial response. If that navigation got no response or a status of 400 or
more, and its host has a block on this page, `web_fetch` returns the redirect
form of the block message for that URL. A navigation that got a successful
response is never reported, even if a subresource on the same host was
blocked. If that navigation got a status of 400 or more and has no block,
`web_fetch` returns an HTTP error that names both URLs, the same rule as for
the initial response. If the page ends on a non-http(s) URL, such as Chromium's error page,
and no block is found, `web_fetch` returns a network error that names the URL
the page tried to open. It never returns the error page text. The final URL
in the result is read after the wait, so it shows where a script navigation
ended.

Closing a page aborts that page's pending dials at once, including every
parallel connection attempt. Without this, attempts to unreachable addresses
would stay open until the OS connect timeout. A request cancelled this way is
closed without a status, and no block is recorded. Stopping the proxy aborts
all pending dials. A blocked
subresource (an image, a script, an iframe) does not fail the page. The page
renders without it.

If the proxy cannot start, `web_fetch` fails with
`Could not start the web_fetch network guard: ...`. It does not fall back to
a browser without the proxy.

## Upstream proxy

`web_fetch` reads the same proxy variables, in the same order, as the rest of
kimchi (`src/http/proxy-env.ts`). It has its own matcher, because it must check
each connection before it is made. See [Differences from other kimchi
traffic](#differences-from-other-kimchi-traffic).

| Target | Variables, first set wins |
| --- | --- |
| `https:` | `KIMCHI_PROXY`, `HTTPS_PROXY`, `https_proxy` |
| `http:` | `KIMCHI_PROXY`, `HTTP_PROXY`, `http_proxy` |
| Exceptions | `KIMCHI_NO_PROXY`, `NO_PROXY`, `no_proxy` |

- A value without a scheme means an HTTP proxy, like curl
  (`proxy.corp:3128` is `http://proxy.corp:3128`).
- `http://` and `https://` proxies are supported. An `https://` proxy is
  reached over TLS. Its certificate must match the proxy host name and be
  signed by a CA in the runtime's built-in list. To trust a company CA, set
  `NODE_EXTRA_CA_CERTS` to its PEM file.
- Any other scheme, such as `socks5://`, is a config error. A certificate or
  TLS protocol failure with an `https://` proxy is a config error too. A
  reset or a closed connection is a network error and is retried.
- A config error names the variable and never prints the value, because the
  value may contain credentials. It is not retried. The browser path reports
  the same message as the native HTTP path instead of an empty 502 or a
  generic navigation failure.
- Credentials in the URL (`http://user:pass@proxy:3128`) are sent as
  `Proxy-Authorization: Basic`. Special characters in them must be
  percent-encoded.
- The proxy port defaults to 80 for `http://` and 443 for `https://`.

When a proxy applies to the target, `dial()`:

1. Checks a literal IP host, or applies the hostname rules, as usual.
2. Resolves a hostname locally and checks **every** answer. Any blocked answer
   blocks the whole fetch; kimchi does not discard a blocked answer and select
   a different public one. A DNS failure or an empty answer also fails the
   fetch before it connects to the proxy.
3. Selects the first validated address only after every answer has passed.
   A literal target uses its canonical validated address.
4. Connects to the proxy, over TLS for an `https://` proxy. Both http and
   https targets use `CONNECT`; the authority is the validated numeric address
   by default (see the hostname opt-in below). The client then sends an
   origin-form request through that tunnel.

   Setting `KIMCHI_WEB_FETCH_PROXY_HOSTNAME_CONNECT=1` (or `true`) opts into
   CONNECTing with the validated hostname instead. Kimchi still resolves the
   hostname locally and applies the address policy to every answer before the
   CONNECT; the upstream proxy then resolves the name for the final
   connection. Use this with hostname-filtering proxies such as the nono
   sandbox proxy, which match `CONNECT <hostname>:port` against a domain
   allowlist and reject numeric targets. It trades the proxy-side DNS pinning
   guarantee for compatibility: the proxy's answer is not pinned to the
   locally checked address, so enable it only when the proxy is trusted to
   enforce its own destination policy. Literal IP targets are still sent as
   canonical numeric addresses. This is an operator-level environment opt-in
   only; it is never read from project config.

The original hostname remains in the HTTP `Host` header and in TLS
`servername`/certificate verification. In the default numeric mode the
upstream proxy therefore routes to the address kimchi checked, while the
origin sees the logical host and the browser/native client authenticates the
expected certificate name. Plain HTTP
cannot safely use absolute-form with the numeric address: RFC 9112 section
3.2.2 requires a proxy to ignore the received `Host` and generate a replacement
from the absolute-form target, which would make the origin see the numeric
address. A failed numeric `CONNECT` is not retried with the original hostname
or with absolute-form.

The default numeric mode requires working local DNS and a proxy that can route
numeric IPv4 or IPv6 destinations and accepts `CONNECT` to the origin's port,
including non-443 ports. Some proxies (Squid with its default `CONNECT` ACL)
refuse non-443 destinations; that refusal fails closed without a hostname or
absolute-form fallback. Selecting the first validated answer can reduce
availability when that address is unreachable through the proxy even though a
later answer would work. These constraints fail closed rather than restoring
an unchecked hostname request. In the hostname opt-in mode the proxy must
accept `CONNECT <hostname>:port`; kimchi still requires working local DNS and
applies the same local address checks before the CONNECT.

Apart from the explicit `KIMCHI_WEB_FETCH_PROXY_HOSTNAME_CONNECT` opt-in
above, there is no separate "trust the proxy's DNS" mode. Setting an ordinary
`HTTP_PROXY`/`HTTPS_PROXY` variable selects forwarding; it is not operator
evidence that the proxy enforces kimchi's destination-address policy and does
not relax that policy.

Use `NO_PROXY` for targets that should be dialed directly. Direct targets get
the full check, DNS pinning and Happy Eyeballs address racing.

### NO_PROXY forms

Entries are separated by commas or whitespace. Matching ignores case and a
trailing dot.

| Entry | Matches |
| --- | --- |
| `*` | every target |
| `*:8080` | every target on port 8080 |
| `example.com` or `.example.com` | `example.com` and every subdomain |
| `*.example.com` | subdomains of `example.com` only, not `example.com` itself |
| `example.com:8080` | that name and its subdomains, on port 8080 only |
| `10.1.2.3` | that IP literal only |
| `::1` or `[::1]` | that IPv6 literal |
| `[::1]:8080` | that IPv6 literal on port 8080 |
| `10.0.0.0/8`, `fd00::/8` | IP literal targets inside the CIDR range |

Suffix matching applies to names only. `0.1` does not match `10.0.0.1`. A
CIDR entry matches IP literal targets, not names that resolve into the range.

### Differences from other kimchi traffic

Model and API traffic uses undici under Node and the built-in proxy support
under Bun. The variable names are the same, but two rules differ:

- `web_fetch` accepts CIDR entries in `NO_PROXY`. undici does not. Under
  Node, with `NO_PROXY=10.0.0.0/8`, a `web_fetch` to `10.1.2.3` connects
  directly while other traffic to that address uses the proxy.
- `web_fetch` supports only `http://` and `https://` proxy URLs. With a
  `socks5://` proxy, other traffic may work while `web_fetch` fails with a
  config error that names the variable.

## ACP

There is no new ACP notification, ext method or capability. A failed
`web_fetch` result is not marked as a tool error, so an ACP client gets the
tool call with status `completed` and the `Error: ...` text as its content.
That was already true before this guard. The red first line is TUI-only.

What a client that opts into nothing sees change: the text of a blocked or
failed `web_fetch` result. Nothing changes between turns or on replay.

## Tests

- `egress/policy.test.ts`: every address table row, with and without the
  opt-in.
- `egress/dialer.test.ts`: the same table through the real dialer, DNS
  pinning, mixed DNS answers, the IPv4/IPv6 connection race, and numeric
  upstream-proxy binding, including DNS-failure and divergent-resolution
  cases with zero private-sink connections, plus the
  `KIMCHI_WEB_FETCH_PROXY_HOSTNAME_CONNECT` hostname-CONNECT opt-in.
- `egress/http-client.test.ts`: redirects to blocked targets, with a check
  that the internal test server gets zero requests. Also https to an IP
  address, numeric `CONNECT` tunnels with original Host/SNI, and bodies that
  are cut short.
- `egress/proxy.test.ts`: proxy credentials, blocked `CONNECT` and
  absolute-form requests, per-page recording of blocks, proxy config errors,
  numeric upstream `CONNECT` and DNS-failure refusal, a client that leaves
  during the dial, and an upstream FIN or RST after a short body.
- `browser-pool.test.ts`: the pinned launch flags and context options, and
  the idle timer while pages are open.
- `page-fetcher.test.ts`, `execute-handler.test.ts` and
  `tool-rendering.test.ts`: block, downgrade and response-size error
  handling, extraction avoidance, and the red error line in the TUI.
- `fetch-error.test.ts`, `page-fetcher.test.ts`, `execute-handler.test.ts`
  and `tool-rendering.test.ts` also retain legacy synthetic unchecked-host
  warning fixtures for compatibility, and those tests still pass. New
  production fetches never populate `uncheckedHosts`: local DNS failures and
  non-canonical resolver answers are rejected before forwarding.
- `https-downgrade-guard.test.ts` and
  `https-downgrade-guard.integration.test.ts`: protocol provenance and real
  Chromium single/multi-hop, script-navigation and subresource downgrade
  cases, with zero cleartext-sink DNS lookups, dials, sockets and requests.
- `browser-response-size.integration.test.ts`: real Chromium early declared-
  length rejection, gradual chunked HTML, decoded HTTPS gzip, sender abort
  before terminal chunks/trailers, and correctly-sized streaming/compressed
  controls. Browser integration files skip when no Playwright browser is
  installed.
- `integration.test.ts`: the browser path with a real Chromium, including
  subresources, script navigations, numeric upstream `CONNECT` with zero
  divergent-hostname sink connections, and
  `PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK`. It skips when no
  Playwright browser is installed.
- `src/config.test.ts` and `src/commands/config.test.ts`: the global-only
  setting and the warning about a project config key.
- `src/http/proxy-env.test.ts`: proxy variable and `NO_PROXY` parsing,
  including `*.example.com` and `*:port` entries.
- `tests/e2e/tui/web-fetch-egress.test.ts`: the guard in the built binary.
  A blocked loopback fetch, a redirect to `0.0.0.0` that stays blocked with
  the opt-in, a loopback fetch that works after the opt-in, and fail-closed
  local DNS resolution behind an upstream proxy.
