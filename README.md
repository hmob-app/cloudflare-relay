# hmob relay for Cloudflare

A relay for [hmob](https://hmob-app.github.io/) that you deploy to your own
Cloudflare account, on the Workers Free plan. With it your host needs no open
port, no VPN and no Tailscale: the host and the phone both dial out to the relay,
and the relay passes their messages along.

```
iPhone ──wss──►  Cloudflare Worker  ◄──wss── hmob relay run (your host)
                 └ one Durable Object
                   holds the open sockets
```

The relay only ever handles ciphertext. Every terminal frame is sealed end to end
by the phone and the host with a key from the pairing QR code, which never reaches
the relay. It speaks the same protocol as hmob's AWS relay, so the app and the host
work with either one unchanged.

## What it costs

Nothing for one person's use, on the Workers Free plan, as Cloudflare prices it
today. The Worker and the Durable Object are metered separately, each with a daily
allowance that resets at 00:00 UTC: 100,000 Worker requests, and for Durable Objects
100,000 requests and 13,000 GB-seconds. Every connection is one Worker request and
one Durable Object request, and:

- 20 incoming WebSocket messages count as one Durable Object request; outgoing
  messages are not billed;
- keep-alives are answered by the runtime itself and do not wake the relay;
- between messages the relay hibernates and accrues no duration.

Watching an agent for an hour sends roughly 15,000 messages: about 750 requests and,
at most, 460 GB-seconds. Eight busy hours a day stay well inside the free
allowances. Past an allowance, further requests fail until the daily reset. The
Workers Paid plan (from $5 a month, usage beyond its included amounts billed on top)
lifts the daily limits.

## Deploy

You need Node.js 24, hmob installed on the host, and a Cloudflare account with a
workers.dev subdomain (the dashboard offers one the first time you open Workers).

```sh
git clone https://github.com/hmob-app/cloudflare-relay.git && cd cloudflare-relay
npx wrangler login                    # once, opens a browser; over SSH add --device
scripts/deploy.sh --location apac     # pick the region nearest your host
                                      # add --domain relay.example.com for your own hostname
hmob add "My phone"                   # scan the QR with the app
```

`hmob add` shows the QR and, the first time, installs the relay bridge as a service
that starts at boot (launchd on macOS, a systemd user unit on Linux). Run it again
for each phone or iPad; the running bridge picks the new device up within seconds.
`hmob devices` lists them and `hmob devices --revoke <id>` unpairs one.

`deploy.sh` generates the relay credential, uploads it with the Worker as a
Cloudflare secret, and stores the address and credential in the host's hmob
configuration. The credential is never printed and never appears on a command line.

| Option | Effect |
|---|---|
| `--location HINT` | Where the relay lives: `wnam` `enam` `sam` `weur` `eeur` `apac` `oc` `afr` `me`. Put it near your host. A best-effort hint, used when the Durable Object is first created, at the first connection; later deployments do not move it. |
| `--domain HOST` | Serve the relay at your own hostname, in a zone of this Cloudflare account. Cloudflare creates the DNS record and certificate. Run it from a terminal: wrangler asks there before it takes over an existing DNS record or another Worker's domain, and the script refuses to run without one. Pass it again on every later deployment. |
| `--name NAME` | Worker name, the first part of the address. Default `hmob-relay`. |
| `--rotate` | Issue a new credential and close every connection made with the old one. Restart the bridge with `hmob install-service --relay`, then pair every phone again with `hmob add`. |
| `--skip-hmob` | Deploy without changing the local hmob configuration. |
| `--delete` | Remove the Worker and the relay state from Cloudflare. |

Run `scripts/deploy.sh` again after pulling a new version: it updates the code and
keeps the credential.

**Several hosts.** Your own hosts can share one relay: it keeps every paired device
in its own room. Configure the other hosts with the same address and credential
(`HMOB_RELAY_TOKEN=… hmob relay configure --url wss://…`, the credential passed
through the environment). Do not share a relay with other people: anyone with the
credential who learns a pair id can take that seat and cut its device off. They
still cannot read or forge a frame. Each person deploys their own, or one person
deploys several under different `--name`s.

## What the relay can and cannot see

| The relay sees | The relay never sees |
|---|---|
| a pair id: 16 hex digits of a one-way hash of the pairing key | keystrokes and terminal output |
| whether a socket is the host or the phone | session, workspace and agent names |
| when sockets connect and disconnect, and message sizes | anything hmob reads from or writes to herdr |
| | the pairing key |

Logs are off (`observability.enabled: false` in `wrangler.jsonc`). When on, the relay
logs a shortened pair id and a role, never a message.

The relay credential only keeps strangers from using your relay. Someone who has it
can connect but cannot read or forge a single frame. The pairing QR is what grants
access to your terminal: treat it like a password.

## Limits

- **No lock-screen push.** Notifications through Apple's push service need the app
  developer's key, which a self-deployed relay does not have. The app says push is
  unavailable; everything else works.
- **One Durable Object per deployment.** It holds at most 64 sockets, plenty for one
  person's devices. Messages are limited to 128 KB, as on the AWS relay.
- **Reach.** `*.workers.dev` addresses are reported to be unreliable from some
  networks, mainland China among them. Deploy with `--domain`, or use another
  relay, if your phone cannot connect.
- **Open to anyone who knows the address.** A request without the credential is
  refused at once, but still counts as a Worker request: someone who hammers the
  address can use up the day's free allowance. On your own domain, a Cloudflare
  rate limiting rule in front of the hostname stops that before the Worker runs.
- **A credential holder can fill the relay.** Its 64 sockets are shared by everyone
  with the credential. If it leaks, run `scripts/deploy.sh --rotate`.
- **Restarts.** A new deployment reaches the relay the next time it hibernates, or
  when Cloudflare restarts it; open connections usually survive. When the relay
  does restart, the host and the app reconnect on their own.

## Development

```sh
npm ci
npm test              # relay tests in workerd, then deploy.sh tests
npm run typecheck
npm run dev           # local relay on http://127.0.0.1:8787 (put RELAY_TOKEN in .dev.vars)
```

The relay tests run inside workerd, the Workers runtime, because WebSocket
hibernation, attachments and auto-responses exist only there. They cover the
protocol the clients depend on: error codes and their `retryable` flag, presence,
takeover of a seat by a newer connection, size limits, push handling and state that
survives hibernation. `deploy.sh` is tested against stand-ins for `wrangler` and
`hmob` that record every argument, so the tests can check that the credential never
reaches a command line.

| File | Role |
|---|---|
| `src/index.ts` | Worker: checks the credential, hands the socket to the Durable Object |
| `src/relay.ts` | Durable Object: rooms, presence, forwarding |
| `src/protocol.ts` | Message types, error codes and limits shared with the clients |
| `scripts/deploy.sh` | Deploy, rotate, delete; configures the local hmob |

## License

[MIT](LICENSE). This repository holds only the relay; hmob itself is not open source.
