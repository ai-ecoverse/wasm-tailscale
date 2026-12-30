# wasm-tailscale

![A long fox tail lies on a red kitchen scale](https://raw.githubusercontent.com/ai-ecoverse/wasm-tailscale/main/docs/hero.webp)

[Tailscale](https://github.com/tailscale/tailscale)'s browser client, tsconnect (Go compiled to `js/wasm`), with the APIs [SLICC](https://github.com/ai-ecoverse/slicc-bios) needs to use a tailnet as a network transport. It's published as [`@ai-ecoverse/wasm-tailscale`](https://www.npmjs.com/package/@ai-ecoverse/wasm-tailscale).

This repo holds no Tailscale source. It pins a Tailscale tag in [`upstream.json`](upstream.json) and keeps SLICC's changes as a readable patch series in [`patches/`](patches/). [`build.sh`](build.sh) clones the tag, checks the commit, applies the patches and builds `package/dist/`.

## Sign in from a terminal

Use Node.js 24+ on macOS or Linux, or Bun (tested with 1.4.3 on Apple Silicon). The packed CLI includes the WASM build. In a checkout, run `./build.sh` first. The module needs Go's `gojs` imports from `wasm_exec.js`, JavaScript fetch and WebSockets. A standalone WASI runtime cannot load it.

With the npm package installed, run `wasm-tailscale` (which uses Node). From a checkout or extracted archive, use `node package/bin/wasm-tailscale.mjs` or `bun package/bin/wasm-tailscale.mjs` in its place.

```sh
wasm-tailscale up --hostname my-laptop
wasm-tailscale ip -4
wasm-tailscale serve --bg --socks5 1080 --forward 8080:3000
wasm-tailscale status --json
wasm-tailscale serve reset
wasm-tailscale down
```

Open the link printed by `up` to approve the device. Only traffic sent through the CLI uses the tailnet. The CLI installs no native Tailscale client, system routes, DNS settings, network extension or startup service.

### Device and process lifetime

- `login` signs in and exits. `up` signs in if needed and leaves a userspace node running in the background. Either accepts `--hostname NAME`, `--login-server URL` (alias `--control-url`, for example a Headscale HTTPS URL), and `--auth-key=file:PATH` or `--auth-key-stdin < keyfile`. Use a non-ephemeral key for a persistent device. Keep literal keys out of command arguments.
- `up` and `serve` share the live node with other commands using a private Unix socket. You can run concurrent connections, Rex and diagnostics on one identity. Without a running node, client commands connect for their own lifetime. Use `down` before changing the login.
- `down` stops the process, listeners and active connections but keeps the device identity. `logout` also signs out. Background mode lasts until stopped or the process exits, with no automatic restart at boot.
- **Keep the state directory private.** It contains the device and certificate keys in an unencrypted SQLite database. The default is `~/.local/state/wasm-tailscale` (directory mode 0700, database and socket mode 0600). Processes running as your user can operate the node. Choose a short, separate `--state-dir DIR` before the command for each identity or control server.

### Inspect the tailnet and connect

| Command | Behavior |
| --- | --- |
| `status` / `status --json` | Compact WASM status (including `shieldsUp`) or the full upstream Tailscale status JSON |
| `ip [-1\|-4\|-6] [HOST]` | Addresses for this device or a peer, optionally the first, IPv4 or IPv6 only |
| `whoami [--json]` / `whois [--json] IP[:PORT]` | Device and user identity from the tailnet map |
| `ping [--c COUNT] HOST` | One TSMP probe by default, up to 100 with `--c`. Peers can block TSMP. |
| `version [--json]` | Package and Tailscale versions, or the full build manifest. Works offline. |
| `nc HOST PORT` | Connect stdin and stdout to a tailnet TCP port |
| `ssh [USER@]HOST [COMMAND...]` | Run system OpenSSH through `nc` as its ProxyCommand. OpenSSH's usual host key checks apply. The wrapper does not import host keys from Tailscale. |

Use `up --exit-node HOST` or `serve --exit-node HOST --socks5 1080` to select an approved exit node for this WASM node's traffic. Use `set --exit-node HOST` to change it while running, or `set --exit-node=` to clear it. Selection is scoped to the running node. The host's system routing stays unchanged.

### Run a SOCKS5 proxy or forward TCP ports

```sh
wasm-tailscale serve --socks5 1080 --forward 8080:3000 --forward 8443:4443
```

Run either option on its own or combine them. Leave the command running or add `--bg`. Ctrl+C stops a foreground group and any node it started. If you already ran `up`, the shared node stays online. Use `serve status [--json]` to inspect the group and `serve reset` to remove it before configuring a new one. Listener settings are never saved.

- **Outbound SOCKS5** listens on `127.0.0.1:1080`. Try `curl --proxy socks5h://127.0.0.1:1080 http://my-server:8080/`. The `h` sends the hostname through the proxy so MagicDNS works. It supports TCP CONNECT with hostnames, IPv4 and IPv6. Any local process can use it without authentication. UDP ASSOCIATE and BIND are unsupported.
- **Inbound TCP** maps each `TAILNET_PORT:LOCAL_PORT` to `127.0.0.1` on this device. `serve --tcp=8080 tcp://localhost:3000` is equivalent to `serve --forward 8080:3000`. This passes raw TCP bytes without adding TLS or application authentication.
- **HTTPS** uses `serve --https=443 http://localhost:3000` or `serve 3000`. The client needs MagicDNS and [HTTPS certificates enabled in Tailscale](https://tailscale.com/docs/how-to/set-up-https-certificates). This requests a public certificate for the device's full DNS name, which appears in public Certificate Transparency logs. The endpoint stays private to the tailnet. Tailscale's ACME client caches the certificate and checks renewal on TLS handshakes. The proxy checks SNI and Host, strips incoming `Tailscale-*` headers and proxies HTTP to the fixed loopback port. It provides no identity headers or application authentication. If certificate setup fails the listener stays closed.

**All peers permitted by tailnet policy** can use a forwarded service. The local service sees a loopback connection. Do not forward the SOCKS5 listener or services that trust all local callers. The WASM node keeps shields up unless it has inbound mappings. With mappings, the netstack accepts only listed TCP ports on this node's addresses after packet filtering. Resetting the group restores shields.

### Use Rex without installing the Tailscale app

On the **Mac hosting Rex**, check `rex server status`. If Tailscale is off, run `rex server tailscale on --hostname studio-rex` and open the sign-in link shown by `rex server status`. `rex server tailscale login` requests a new link. Once connected, `rex server tailscale pair` shows the address and a QR code. For a server you start yourself, pass `--tailscale` at startup to keep it enabled across restarts. [Rex's built-in Tailscale support](https://www.superlogical.com/rex/docs/linux/remote-access) handles inbound connections and checks the caller's identity. Keep its default owner-only access. The tailnet needs MagicDNS and HTTPS certificates.

On the **connecting device**, sign in as the same owner. Use the short name, full DNS name or HTTPS pairing address. Without additional arguments, the Rex command runs `whoami`.

```sh
wasm-tailscale login
wasm-tailscale rex studio-rex whoami --json
wasm-tailscale rex studio-rex ls
```

This runs the Rex CLI on the connecting device. It looks for `rex` on PATH, then checks the macOS app bundle. Set `REX_BIN` to choose another executable. The client talks to a temporary Unix socket in a private directory. The CLI carries those bytes over the tailnet to the peer's port 443 and verifies the TLS certificate against its full DNS name. It never forwards the hosting Mac's local Rex socket.

## What the patches add

On top of upstream tsconnect's `run`, `login`, `logout`, `ssh` and `fetch(url)`:

- **`fetch(request)`:** a full HTTP request (method, headers, body) through the tailnet, with a streamed response (`read()` / `cancel()`). The hop-by-hop headers listed under `websocket` below, and Content-Length, are dropped from the request; Host sets the request's host. `manualRedirects` returns redirects unfollowed. With `encodedBodies` off, Go negotiates gzip and decodes the body. TLS is Go's own, verified against Mozilla's root certificates, which the build embeds because Go has no system roots under `js/wasm`. No CORS applies.
- **`dial(network, addr)`:** a raw TCP (or UDP) connection with `read()`, `write()`, `closeWrite()` (`shutdown(SHUT_WR)`) and `close()`. Don't use a connection after `close()`: its functions are released about a second later, and calling one then throws "call to released function". Each dial gives up after 30 s.
- **`websocket({ url, protocols, headers, signal })`:** a WebSocket over the tailnet, on the same dialer as `fetch` and `dial`: a public host goes through the exit node, a tailnet name or address to the peer. It's Go's WebSocket ([coder/websocket](https://github.com/coder/websocket)'s Go implementation, which upstream builds only outside `js/wasm`, so patch 0015 copies it into `tempfork/coder/websocket`), never the browser's: the handshake goes through the netstack, so no browser cookies, `Origin` or CORS ever apply. `wss:` is verified against the bundled roots, as `fetch` is. It resolves to an object in the shape of the kernel's `RealmWebSocket`:
  - `protocol`: the subprotocol the server chose, or `""`; `buffered`: the bytes given to `send` and not yet written;
  - `send(string | Uint8Array | ArrayBuffer)`: queues a text or binary message. It returns an `Error` instead of throwing: `code: 'EPIPE'` once the socket is closing, `code: 'EMSGSIZE'` for a message over 64 MiB, which also closes the socket with 1009. A string is measured before it's copied into Go, so an oversized one costs Go no memory;
  - `messages`: an async iterable (`for await`), or call `messages.next()` for `{ value, done }`. Each value is a whole message (fragments reassembled): a string for text, a `Uint8Array` for binary. `return()` drops what's left. A received message over 64 MiB closes the socket with 1009. Pings are answered in Go and never surfaced. Up to 16 MiB of messages wait for `next()`; beyond that Go stops reading, and the peer feels TCP's back pressure;
  - `close(code, reason)`: sends a close frame after what `send` queued. A code a client can't send becomes 1000; the reason is cut to 123 bytes at a UTF-8 boundary. As in a browser's CLOSING state, messages the peer sends before its own close frame still arrive in `messages`; the peer has 5 s to send that frame, or the connection is torn down;
  - `closed`: a promise of `{ code, reason }`, from the peer's close frame, whether it started the close or answered ours, 1005 for a frame without a code, 1006 for a connection that ended without one.

  `headers` (`[name, value][]`) go into the handshake, except Host, `Sec-WebSocket-*`, Cookie, Content-Length and the hop-by-hop headers: Connection and the headers it names, Keep-Alive, Proxy-Authorization, Proxy-Authenticate, Proxy-Connection, TE, Trailer, Transfer-Encoding and Upgrade (the handshake sets its own Connection and Upgrade). A refused handshake rejects with an `Error` whose `status` is the HTTP status (403 and so on); redirects aren't followed, as in a browser. `signal` (an `AbortSignal`) cancels the handshake, which rejects with `signal.reason`, and closes an open socket with 1001: what `send` queued is dropped, and a write in progress is cancelled, which tears the connection down (then `closed` gives 1006), since a peer that stops reading could otherwise hold the close back forever. Once `closed` has settled and `messages` has ended, the object's functions become plain JS stand-ins and Go's are released a second later, so don't keep references to them past that. A closed socket keeps its unread messages for a reader that's still busy, with three exceptions, in which it drops them and is released the same way: its `signal` was aborted (the owner is gone), it held over 16 MiB when it closed, or `messages` got no `next()` for 5 minutes after the close. Dropped messages are never a silent end: `next()` then rejects, with `signal.reason` after an abort, and otherwise with an `Error` whose `code` is `'EDROPPED'` and whose `dropped` is the number of messages lost. `messages.return()` drops them on purpose and says done.
- **`setExitNode(expr)`:** `""` for none, `auto:any`, an IP, a MagicDNS name or a stable node ID. A name or ID is selected by the node's address, because an `ExitNodeID` set through `EditPrefs` came back empty on headscale.
- **`status()`:** the backend state, this node, its peers, the exit node, `shieldsUp` and `controlURL`, as JSON. It can be called from the `notify*` callbacks, which the patches deliver on their own JS task. Upstream calls them synchronously from inside Go, where calling back into Go deadlocks js/wasm's single thread. The `stateStorage` callbacks have to stay synchronous, because Go needs `getState`'s answer. Inside them, `status()` returns an `Error` instead of hanging. Defer it there with `setTimeout(…, 0)`. A callback that throws doesn't end the Go program:
  - a throwing `notify*` callback is reported through `notifyPanicRecover`, and the node keeps running;
  - a throwing `stateStorage` callback becomes a storage error inside Go. What follows depends on when it happens:
    - while `newIPN` builds the backend, `newIPN` returns an `Error` (`newIPN: <step>: …`) instead of a node;
    - during `run()`'s start, the node stays stopped in `NoState`, and `notifyPanicRecover` reports `Tailscale could not start: …`. A later `login()` or `login(key)` runs the start again: once storage works, it reaches `NeedsLogin`; if it still fails, it reports the failure again;
    - later, Tailscale handles it like any failed state write: the change isn't saved, and the node keeps running.
- **`login(authKey)`:** logs in with an auth key that arrives after start, for example one pasted by the user. The key is only an option of that one start; it's never stored. Both `login()` and `login(authKey)` are refused before `run()`, and wait for `run()`'s start to finish. Logins and `logout()` run one at a time, so a burst of them (as when a page logs in on every `NeedsLogin` while the user pastes a key) can't meet the backend between two control clients.
- **Configuration:** `newIPN` takes `exitNode`, `ephemeral` (default `true`, as upstream) and `logUpload` (default `false`, so nothing goes to `log.tailscale.com`). An empty `controlURL` means Tailscale's default control server.
- **Headscale 0.29.8 or newer** is needed to reach peers older than Tailscale 1.106. Since 1.106, Tailscale uses a hybrid post-quantum WireGuard handshake with every peer whose capability version supports it. Older headscale releases report this node's own version for every peer (headscale 3724), so older peers get a handshake they can't answer and connections to them time out.
- **Shields up by default.** The browser client and the CLI without inbound mappings refuse incoming connections. `run()` applies the shields setting for this invocation, the configured control server, the hostname and accepted routes. The same prefs are applied again before every login (with or without a key), after `logout()` (which replaces the profile with Tailscale's defaults: shields down, the default control server), and whenever a prefs change drops any of them. Logins wait until `run()`'s start has returned.
- **Subnet routes are accepted** (`RouteAll` is true, unlike upstream's tsconnect). Routes that other nodes advertise are used, and traffic to them goes to the advertising peer, not to the exit node.
- **Build features:** the build keeps `useexitnode`, `peerapiclient` (DNS through the exit node) and `useroutes`. The peerapi server, Tailscale Serve, SSH server, Taildrop and Drive stay compiled out. The CLI uses the netstack TCP hook for explicit forwards and the Tailscale ACME feature for HTTPS.

## The package

- `dist/main.wasm`: about 33 MB, 5.3 MB with brotli.
- `dist/wasm_exec.js`: from the same Go toolchain.
- `dist/build-info.json`: the Tailscale tag and commit, the Go version (go1.27.3 or newer, which refuses the distrusted eMudhra intermediates of GO-2026-6809), the sha256 of every patch and file.
- `THIRD-PARTY-NOTICES.md`: the licences of everything linked into `main.wasm` (see below).
- `index.d.ts`: the API above.

To load it, run `wasm_exec.js` (it defines `globalThis.Go`), instantiate `main.wasm` with `new Go().importObject`, call `go.run(instance)`, and wait for `globalThis.newIPN`. `newIPN` is a single global per JavaScript realm, so run it in its own worker.

**`stateStorage` holds secrets.** The module keeps `_machinekey`, `log-policy` and the profile state there. With `ephemeral: false`, that includes the node's private key, so whoever holds the storage can act as the node. Embedders must store it like a credential: not in `localStorage` on a shared origin, not in logs. The auth key is never written to `stateStorage`.

`THIRD-PARTY-NOTICES.md` lists every Go module linked into `main.wasm`, with its licence, copyright and NOTICE files, plus the Go standard library's licence. `build.sh` generates it from `go list -deps` with the build's tags.

Versions are `<tailscale version>-<n>`, for example `1.106.7-1`; `n` counts releases of the same tag.

## Build

```sh
./build.sh          # clones into .build/tailscale, or set TAILSCALE_SRC
npm test            # builds, then runs every test below but logout-check
node test/release.mjs # the next build number and the release's tarball check
node test/go-version.mjs # main.wasm is built with go1.27.3 or newer, as build-info.json says
test/emudhra.sh # the build's Go refuses the eMudhra test chains on js/wasm, run with only PATH so a large environment can't break it
node test/smoke.mjs # reaches Tailscale's control plane, checks shields up and the API
HEADSCALE=… node test/cli.mjs # approve a CLI login locally, rejoin from another process and log out
node test/rex.mjs # local TLS and private socket test, requires openssl
HEADSCALE=… node test/serve.mjs # two WASM nodes, curl through SOCKS5, TCP forwarding and shields
HEADSCALE=… node test/control.mjs # background node, live reconfiguration, TSMP, identity, nc and SSH
(cd .build/tailscale && ./tool/go test ./cmd/tsconnect/wasm/httpsproxy) # HTTPS with a local test certificate
node test/empty-control-url.mjs # an empty controlURL settles on the default
node test/throwing-callbacks.mjs # throwing callbacks are survived and reported
node test/storage-failure.mjs newipn # broken storage: newIPN returns an Error
node test/storage-failure.mjs start  # broken storage during run(): reported, login() retries, works once storage recovers
node test/login-bursts.mjs healthy  # l,k,l and l,l,k,l login bursts survive
node test/login-bursts.mjs failed-start # the same after a failed start, then a URL once storage recovers
scripts/local-tailnet.sh # a tailnet of its own: join, dial a peer, half-close, WebSockets to the peer by address and name, nothing inbound, exit node by name and ID
node test/logout-check.mjs # interactive: join, logout, login again; prints sign-in links to /tmp/logout-check.out
```

`scripts/local-tailnet.sh` downloads pinned, sha256-checked headscale 0.29.9 and Tailscale 1.104.7 (Linux x86_64) into a temporary directory, or uses `HEADSCALE`, `TAILSCALED` and `TAILSCALE` when all three are set, and runs the local tailnet, CLI, forwarding and control tests.

The build uses Tailscale's pinned Go toolchain (`./tool/go`), `-trimpath`, `-buildvcs=false` and an empty build ID, so the same tag, patches and version give the same `main.wasm` on any machine. The version is baked in, so a build outside a release says `0.0.0-dev`.

## Updating

To move to a new Tailscale tag, rebase the patch series onto it. In a Tailscale clone, apply `patches/*.patch` to the old tag with `git am`, rebase onto the new tag, then refresh `patches/` with `git format-patch <new-tag>..HEAD`. Update `upstream.json`, and the Tailscale version `scripts/local-tailnet.sh` downloads. The first release of the new tag is `<new version>-1`.

## CI

[`ci.yml`](.github/workflows/ci.yml) runs [slicc-shared-web's pipeline](https://github.com/ai-ecoverse/slicc-shared-web#pipeline) on every pull request, in the merge queue and on `main`. `npm run lint` runs shellcheck and checks that `patches/` applies to the pinned tag; `npm test` builds and runs the tests above, in one job; on a pull request, Claude and Codex review the change.

Every push to `main` with a `fix`, `feat` or `perf` commit since the last release releases, through semantic-release ([`.releaserc.json`](.releaserc.json)). [`scripts/release.mjs`](scripts/release.mjs) picks the version, one past the highest `n` npm has for the tag in `upstream.json`, builds `package/` with it and packs it with this README and the LICENSE. It refuses a tarball whose files aren't the ones this build wrote (by `build-info.json` and by the build's own files), that was built from another commit or version, or that holds links or entries outside `package/`. It publishes that tarball with npm trusted publishing (OIDC) and provenance, under `latest`, and the GitHub release names it. semantic-release keeps its own count in the `release-X.Y.Z` git tags, which only mark what has been released.

## License

BSD 3-Clause, as Tailscale's (see [LICENSE](LICENSE)). The patches are under the same license. `main.wasm` also contains code under Apache-2.0, MIT and BSD licences; see `THIRD-PARTY-NOTICES.md` in the package.
