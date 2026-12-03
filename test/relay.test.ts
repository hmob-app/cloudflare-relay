import { SELF, env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Relay } from "../src/relay";

const TOKEN = "test-relay-token-0123456789abcdefghijkl";
let pairCounter = 0;
const open: Client[] = [];

// A fresh room per test, so tests never see each other's sockets.
function newPair(): string {
  pairCounter += 1;
  return (Date.now().toString(16) + pairCounter.toString(16).padStart(4, "0")).slice(-16).padStart(16, "0");
}

class Client {
  readonly texts: string[] = [];
  closed: { code: number; reason: string } | null = null;
  private waiters: (() => void)[] = [];

  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener("message", (event) => {
      this.texts.push(typeof event.data === "string" ? event.data : "<binary>");
      this.wake();
    });
    ws.addEventListener("close", (event) => {
      this.closed = { code: event.code, reason: event.reason };
      this.wake();
    });
  }

  send(message: unknown): void {
    this.ws.send(typeof message === "string" ? message : JSON.stringify(message));
  }

  messages(): Record<string, unknown>[] {
    return this.texts.map((t) => JSON.parse(t) as Record<string, unknown>);
  }

  // The first message matching `match` that arrives, or a timeout failure.
  async next(match: (m: Record<string, unknown>) => boolean, ms = 2000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = this.messages().find(match);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no matching message; got ${JSON.stringify(this.texts)}`);
      await this.wait(deadline - Date.now());
    }
  }

  async nextOfType(t: string, ms?: number): Promise<Record<string, unknown>> {
    return this.next((m) => m.t === t, ms);
  }

  async waitClosed(ms = 2000): Promise<{ code: number; reason: string }> {
    const deadline = Date.now() + ms;
    while (!this.closed) {
      if (Date.now() > deadline) throw new Error("socket was not closed");
      await this.wait(deadline - Date.now());
    }
    return this.closed;
  }

  // Let anything in flight arrive, for assertions that something did NOT happen.
  async settle(ms = 150): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(ms, 0));
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }
}

async function connect(auth: string | null = `Bearer ${TOKEN}`): Promise<Client> {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (auth !== null) headers.Authorization = auth;
  const response = await SELF.fetch("https://relay.test/", { headers });
  expect(response.status).toBe(101);
  const client = new Client(response.webSocket!);
  open.push(client);
  return client;
}

function relayStub(): DurableObjectStub<Relay> {
  return env.RELAY.get(env.RELAY.idFromName("relay"));
}

// The relay's server-side socket that holds a seat.
function serverSocketOf(state: DurableObjectState, pair: string, role: string): WebSocket {
  const found = state.getWebSockets().find((ws) => {
    const a = ws.deserializeAttachment() as { seat?: { pair: string; role: string } | null } | null;
    return a?.seat?.pair === pair && a.seat.role === role;
  });
  if (!found) throw new Error(`no socket holds ${role} of ${pair}`);
  return found;
}

// Make a socket look as if an earlier credential had admitted it.
async function ageCredential(pair: string, role: string): Promise<void> {
  await runInDurableObject(relayStub(), (_instance, state) => {
    const ws = serverSocketOf(state, pair, role);
    ws.serializeAttachment({ ...(ws.deserializeAttachment() as object), gen: "0000000000000000" });
  });
}

async function joined(role: "host" | "phone", pair: string): Promise<Client> {
  const client = await connect();
  client.send({ t: "join", role, pair });
  await client.nextOfType("$joined");
  return client;
}

afterEach(() => {
  for (const c of open.splice(0)) {
    try {
      c.ws.close(1000, "test done");
    } catch {
      // already closed
    }
  }
});

describe("connect", () => {
  it("refuses a request that is not a WebSocket upgrade", async () => {
    const response = await SELF.fetch("https://relay.test/");
    expect(response.status).toBe(426);
  });

  it("refuses a missing credential", async () => {
    const response = await SELF.fetch("https://relay.test/", { headers: { Upgrade: "websocket" } });
    expect(response.status).toBe(401);
    expect(response.webSocket).toBeNull();
  });

  it("refuses a wrong credential, including one that only shares a prefix", async () => {
    for (const auth of ["Bearer wrong", `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, TOKEN, `bearer ${TOKEN}`]) {
      const response = await SELF.fetch("https://relay.test/", {
        headers: { Upgrade: "websocket", Authorization: auth },
      });
      expect(response.status, auth).toBe(401);
    }
  });

  it("fails closed when the relay has no credential configured", async () => {
    const request = new Request("https://relay.test/", {
      headers: { Upgrade: "websocket", Authorization: "Bearer " },
    });
    const response = await worker.fetch(request, { ...env, RELAY_TOKEN: undefined } as Env);
    expect(response.status).toBe(500);
    const short = await worker.fetch(request, { ...env, RELAY_TOKEN: "short" } as Env);
    expect(short.status).toBe(500);
  });
});

describe("join and presence", () => {
  it("answers a join with $joined, and tells both sides when the room is full", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    expect(host.messages().some((m) => m.t === "$peer")).toBe(false);
    const phone = await joined("phone", pair);
    expect(await phone.nextOfType("$peer")).toEqual({ t: "$peer", online: true });
    expect(await host.nextOfType("$peer")).toEqual({ t: "$peer", online: true });
  });

  it("refuses a malformed join", async () => {
    const client = await connect();
    for (const bad of [
      { t: "join", role: "admin", pair: newPair() },
      { t: "join", role: "host", pair: "ABCDEF0123456789" },
      { t: "join", role: "host", pair: "0123" },
      { t: "join", role: "host" },
    ]) {
      client.send(bad);
    }
    await client.settle();
    const errors = client.messages().filter((m) => m.t === "$error");
    expect(errors).toHaveLength(4);
    for (const e of errors) expect(e).toMatchObject({ code: "bad-join", retryable: false });
  });

  it("tells the peer when the other side disconnects", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const phone = await joined("phone", pair);
    await host.nextOfType("$peer");
    phone.ws.close(1000, "bye");
    expect(await host.next((m) => m.t === "$peer" && m.online === false)).toEqual({ t: "$peer", online: false });
  });

  it("lets the newest connection take a seat without reporting the room empty", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const oldPhone = await joined("phone", pair);
    await host.nextOfType("$peer");

    const newPhone = await joined("phone", pair);
    const closed = await oldPhone.waitClosed();
    expect(closed.code).toBe(1001);

    await host.settle();
    // Online again for the new phone, and never offline for the displaced one.
    const peerEvents = host.messages().filter((m) => m.t === "$peer");
    expect(peerEvents.every((m) => m.online === true)).toBe(true);
    expect(peerEvents.length).toBe(2);

    host.send({ t: "f", d: "after-takeover" });
    expect(await newPhone.nextOfType("f")).toEqual({ t: "f", d: "after-takeover" });
  });
});

describe("forwarding", () => {
  it("forwards peer messages verbatim in both directions", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const phone = await joined("phone", pair);
    // Unusual spacing and key order must survive: the relay forwards bytes, not JSON.
    const fromPhone = '{"d":"c2VhbGVk",   "t":"f"}';
    phone.send(fromPhone);
    await host.next((m) => m.t === "f");
    expect(host.texts).toContain(fromPhone);
    const fromHost = '{"t":"hello","d":"AAAA"}';
    host.send(fromHost);
    await phone.next((m) => m.t === "hello");
    expect(phone.texts).toContain(fromHost);
  });

  it("keeps rooms apart", async () => {
    const a = newPair();
    const b = newPair();
    const hostA = await joined("host", a);
    await joined("phone", a);
    const hostB = await joined("host", b);
    const phoneB = await joined("phone", b);
    phoneB.send({ t: "f", d: "for-b" });
    await hostB.nextOfType("f");
    await hostA.settle();
    expect(hostA.messages().some((m) => m.t === "f")).toBe(false);
  });

  it("reports an empty room to a sender with no peer", async () => {
    const host = await joined("host", newPair());
    host.send({ t: "f", d: "nobody" });
    expect(await host.nextOfType("$peer")).toEqual({ t: "$peer", online: false });
  });

  it("refuses a frame from a socket that has not joined, as retryable", async () => {
    const client = await connect();
    client.send({ t: "f", d: "early" });
    expect(await client.nextOfType("$error")).toEqual({
      t: "$error",
      code: "not-joined",
      m: "join first",
      retryable: true,
    });
  });

  it("refuses relay message types from a peer", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const phone = await joined("phone", pair);
    await host.nextOfType("$peer");
    phone.send({ t: "$peer", online: false });
    expect(await phone.nextOfType("$error")).toMatchObject({ code: "reserved-type", retryable: false });
    await host.settle();
    expect(host.messages().filter((m) => m.t === "$peer" && m.online === false)).toHaveLength(0);
  });

  it("refuses anything that is not a JSON object", async () => {
    const client = await connect();
    client.send("not json");
    client.send("[1,2]");
    client.send("null");
    client.ws.send(new Uint8Array([1, 2, 3]));
    await client.settle();
    const errors = client.messages().filter((m) => m.t === "$error");
    expect(errors).toHaveLength(4);
    for (const e of errors) expect(e).toMatchObject({ code: "not-json", retryable: false });
  });

  it("closes a socket that sends a message over the size limit", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const phone = await joined("phone", pair);
    await host.nextOfType("$peer");
    phone.send({ t: "f", d: "x".repeat(128 * 1024) });
    expect((await phone.waitClosed()).code).toBe(1009);
    expect(await host.next((m) => m.t === "$peer" && m.online === false)).toBeTruthy();
  });

  it("forwards a message just under the size limit", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const phone = await joined("phone", pair);
    const body = JSON.stringify({ t: "f", d: "y".repeat(120 * 1024) });
    phone.send(body);
    await host.next((m) => m.t === "f");
    expect(host.texts).toContain(body);
  });
});

describe("keep-alive", () => {
  it("answers the clients' exact ping bytes, and other spellings too", async () => {
    const client = await connect();
    client.send('{"t":"ping"}');
    expect(await client.nextOfType("$pong")).toEqual({ t: "$pong" });
    const spaced = await connect();
    spaced.send('{"t": "ping"}');
    expect(await spaced.nextOfType("$pong")).toEqual({ t: "$pong" });
  });

  it("never forwards a ping to the peer", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const phone = await joined("phone", pair);
    phone.send({ t: "ping" });
    await phone.nextOfType("$pong");
    await host.settle();
    expect(host.texts.some((t) => t.includes('"ping"'))).toBe(false);
  });
});

describe("push", () => {
  const goodToken = "ab".repeat(32);

  it("reports push as unavailable to a joined phone", async () => {
    const phone = await joined("phone", newPair());
    phone.send({ t: "push-register", token: goodToken, sandbox: true });
    expect(await phone.nextOfType("$push")).toEqual({ t: "$push", enabled: false });
  });

  it("refuses registration from a socket that is not a joined phone, as retryable", async () => {
    const lone = await connect();
    lone.send({ t: "push-register", token: goodToken });
    expect(await lone.nextOfType("$error")).toMatchObject({ code: "push-not-joined", retryable: true });
    const host = await joined("host", newPair());
    host.send({ t: "push-register", token: goodToken });
    expect(await host.nextOfType("$error")).toMatchObject({ code: "push-not-joined", retryable: true });
  });

  it("refuses a malformed push token", async () => {
    const phone = await joined("phone", newPair());
    phone.send({ t: "push-register", token: "not-hex" });
    expect(await phone.nextOfType("$error")).toMatchObject({ code: "bad-push-token", retryable: false });
  });

  it("accepts a host's wake and drops it, without forwarding", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const phone = await joined("phone", pair);
    await phone.nextOfType("$peer");
    host.send({ t: "push-wake", kind: "blocked", n: 1, w: "7" });
    await host.settle();
    expect(host.messages().some((m) => m.t === "$error")).toBe(false);
    expect(phone.texts.some((t) => t.includes("push-wake"))).toBe(false);
  });

  it("checks who may wake and what a wake says", async () => {
    const phone = await joined("phone", newPair());
    phone.send({ t: "push-wake", kind: "blocked" });
    expect(await phone.nextOfType("$error")).toMatchObject({ code: "wake-not-joined", retryable: true });
    const host = await joined("host", newPair());
    host.send({ t: "push-wake", kind: "agent claude is waiting" });
    expect(await host.nextOfType("$error")).toMatchObject({ code: "bad-wake-kind", retryable: false });
  });
});

describe("credential rotation", () => {
  it("is checked again by the relay itself, which a Worker on an older version may reach", async () => {
    // The status of a direct upgrade request to the Durable Object. The body is
    // read, or the unfinished response would keep the object from being evicted.
    const upgrade = async (auth?: string) => {
      const response = await relayStub().fetch("https://relay.test/", {
        headers: { Upgrade: "websocket", ...(auth ? { Authorization: auth } : {}) },
      });
      await response.text();
      return response.status;
    };
    expect(await upgrade()).toBe(401);
    expect(await upgrade("Bearer an-older-credential-0123456789abcdef")).toBe(401);
    // The right credential is let through, by every test that connects.
  });

  it("closes a socket admitted by an earlier credential once the relay starts again", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const phone = await joined("phone", pair);
    await host.nextOfType("$peer");
    await ageCredential(pair, "phone");

    await evictDurableObject(relayStub());
    host.send({ t: "f", d: "wake the relay" });
    expect((await phone.waitClosed()).code).toBe(1008);
    // The host is told, and its own socket, admitted by this credential, stays.
    expect(await host.next((m) => m.t === "$peer" && m.online === false)).toEqual({ t: "$peer", online: false });
    expect(host.closed).toBeNull();
  });

  it("closes such a socket when it sends, and forwards nothing from it", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const phone = await joined("phone", pair);
    await host.nextOfType("$peer");
    await ageCredential(pair, "phone");

    phone.send({ t: "f", d: "from-the-old-credential" });
    expect((await phone.waitClosed()).code).toBe(1008);
    await host.settle();
    expect(host.messages().some((m) => m.t === "f")).toBe(false);
  });
});

describe("displaced sockets", () => {
  it("ignore a join that arrives after the socket was displaced", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const newPhone = await joined("phone", pair);

    // A socket in the state displacement leaves it in, whose join was still in
    // flight: it must not take the seat back from its successor.
    const late = await connect();
    await runInDurableObject(relayStub(), (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const a = ws.deserializeAttachment() as { gen: string; seat: unknown; retired?: true } | null;
        if (a && a.seat === null && !a.retired) ws.serializeAttachment({ ...a, retired: true });
      }
    });
    late.send({ t: "join", role: "phone", pair });
    await late.settle();
    expect(late.messages()).toEqual([]);

    host.send({ t: "f", d: "still-the-new-phone" });
    expect(await newPhone.nextOfType("f")).toEqual({ t: "f", d: "still-the-new-phone" });
    expect(newPhone.closed).toBeNull();
  });
});

describe("hibernation", () => {
  it("registers the keep-alive with the runtime, which answers it without waking the relay", async () => {
    await runInDurableObject(relayStub(), (_instance, state) => {
      const pair = state.getWebSocketAutoResponse();
      expect(pair?.request).toBe('{"t":"ping"}');
      expect(pair?.response).toBe('{"t":"$pong"}');
    });
  });

  it("keeps every room across an eviction, and still answers keep-alives", async () => {
    const pair = newPair();
    const host = await joined("host", pair);
    const phone = await joined("phone", pair);
    await host.nextOfType("$peer");

    const stub = env.RELAY.get(env.RELAY.idFromName("relay"));
    await evictDurableObject(stub);

    host.send('{"t":"ping"}');
    expect(await host.nextOfType("$pong")).toEqual({ t: "$pong" });
    phone.send({ t: "f", d: "after-eviction" });
    expect(await host.nextOfType("f")).toEqual({ t: "f", d: "after-eviction" });

    // A new phone after the eviction still displaces the old one correctly.
    const newPhone = await joined("phone", pair);
    expect((await phone.waitClosed()).code).toBe(1001);
    host.send({ t: "f", d: "to-new-phone" });
    expect(await newPhone.nextOfType("f")).toEqual({ t: "f", d: "to-new-phone" });
  });
});
