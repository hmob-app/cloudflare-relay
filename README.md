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

Nothing for one person's use, on the Workers Free plan. A Durable Object on the Free
plan gets 100,000 requests and 13,000 GB-seconds a day (reset at 00:00 UTC), and:

- 20 incoming WebSocket messages count as one request; outgoing messages are free;
- keep-alives are answered by the runtime itself and do not wake the relay;
- between messages the relay hibernates and accrues no duration.

Watching an agent for an hour sends roughly 15,000 messages: about 720 requests and
460 GB-seconds. Eight busy hours a day stay well inside the free limits. If you go
over, further requests fail until the daily reset; the Workers Paid plan
($5/month) lifts the limits.

## Deploy

You need Node.js 24, hmob installed on the host, and a Cloudflare account with a
workers.dev subdomain (the dashboard offers one the first time you open Workers).

```sh
git clone <this repository> && cd cloudflare-relay
npx wrangler login                    # once, opens a browser
scripts/deploy.sh --location apac     # pick the region nearest your host
                                      # add --domain relay.example.com for your own hostname
hmob relay run                        # or: hmob install-service --relay
hmob pair                             # scan with the app
```

`deploy.sh` generates the relay credential, uploads it with the Worker as a
Cloudflare secret, and stores the address and credential in the host's hmob
configuration. The credential is never printed and never appears on a command line.

| Option | Effect |
|---|---|
| `--location HINT` | Where the relay lives: `wnam` `enam` `sam` `weur` `eeur` `apac` `oc` `afr` `me`. Put it near your host. Only the first deployment of a name places it. |
| `--domain HOST` | Serve the relay at your own hostname, in a zone of this Cloudflare account. Cloudflare creates the DNS record and certificate. Pass it again on every later deployment. |
| `--name NAME` | Worker name, the first part of the address. Default `hmob-relay`. |
| `--rotate` | Issue a new credential. Phones paired before must scan a new QR. |
| `--skip-hmob` | Deploy without changing the local hmob configuration. |
| `--delete` | Remove the Worker and the relay state from Cloudflare. |

Run `scripts/deploy.sh` again after pulling a new version: it updates the code and
keeps the credential.

**Several hosts.** Each host can deploy its own relay under its own `--name`, or
share one: the relay keeps every paired device in its own room.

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
- **Restarts.** Deploying a new version restarts the relay; the host and the app
  reconnect on their own within seconds.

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
