// The relay's one Durable Object: every socket of this deployment lands here.
//
// A Durable Object runs one event at a time, so the room table is simply the set
// of open sockets and what each one joined as. There is no index to fall behind
// and no other copy of the state to race against.
//
// Sockets use the hibernation API: between messages the object can be evicted
// from memory while the sockets stay open, and each socket's room survives as
// its attachment. Keep-alives are answered by the runtime without waking it.

import { DurableObject } from "cloudflare:workers";
import {
  CLOSE_GOING_AWAY,
  CLOSE_NORMAL,
  CLOSE_TOO_BIG,
  ERR_BAD_JOIN,
  ERR_BAD_PUSH_TOKEN,
  ERR_BAD_WAKE_KIND,
  ERR_NOT_JOINED,
  ERR_NOT_JSON,
  ERR_PUSH_NOT_JOINED,
  ERR_RESERVED_TYPE,
  ERR_WAKE_NOT_JOINED,
  KEEPALIVE,
  MAX_MESSAGE_BYTES,
  MAX_SOCKETS,
  PAIR_RE,
  PING_TEXT,
  PONG_TEXT,
  PUSH_REGISTER,
  PUSH_TOKEN_RE,
  PUSH_WAKE,
  RELAY_PREFIX,
  ROLE_HOST,
  ROLE_PHONE,
  otherRole,
  redact,
  type Role,
} from "./protocol";

// What a socket has joined. Null until it joins, and again once it has been
// displaced, so a displaced socket's late close cannot speak for the room.
type Seat = { pair: string; role: Role } | null;

export class Relay extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_TEXT, PONG_TEXT));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("websocket only", { status: 426 });
    }
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS) {
      console.log("connect refused: too many open sockets");
      return new Response("too many connections", { status: 503 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(null);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const size = typeof raw === "string" ? new TextEncoder().encode(raw).length : raw.byteLength;
    if (size > MAX_MESSAGE_BYTES) {
      // API Gateway closes the connection over this limit; so does this relay.
      this.leave(ws);
      ws.close(CLOSE_TOO_BIG, "message too big");
      return;
    }
    if (typeof raw !== "string") {
      error(ws, ERR_NOT_JSON, "not json", false);
      return;
    }

    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new TypeError("not an object");
      }
      message = parsed as Record<string, unknown>;
    } catch {
      error(ws, ERR_NOT_JSON, "not json", false);
      return;
    }

    const kind = message.t;
    // A peer may not impersonate the relay: otherwise anyone in the room could
    // forge "$peer offline" to kill the host's terminal.
    if (typeof kind === "string" && kind.startsWith(RELAY_PREFIX)) {
      error(ws, ERR_RESERVED_TYPE, "reserved message type", false);
      return;
    }

    if (kind === "join") {
      this.join(ws, message.role, message.pair);
      return;
    }
    // The runtime answers the exact keep-alive bytes itself; this catches any
    // other spelling of the same message.
    if (kind === KEEPALIVE) {
      send(ws, PONG_TEXT);
      return;
    }

    const seat = seatOf(ws);
    if (kind === PUSH_REGISTER) {
      // Same checks and answers as the AWS relay, but a self-hosted relay has no
      // Apple push key, so registration always reports push as unavailable.
      if (!seat || seat.role !== ROLE_PHONE) {
        error(ws, ERR_PUSH_NOT_JOINED, "only a joined phone may register", true);
        return;
      }
      if (typeof message.token !== "string" || !PUSH_TOKEN_RE.test(message.token)) {
        error(ws, ERR_BAD_PUSH_TOKEN, "bad push token", false);
        return;
      }
      send(ws, JSON.stringify({ t: "$push", enabled: false }));
      return;
    }
    if (kind === PUSH_WAKE) {
      if (!seat || seat.role !== ROLE_HOST) {
        error(ws, ERR_WAKE_NOT_JOINED, "only a joined host may wake", true);
        return;
      }
      if (message.kind !== "blocked" && message.kind !== "done") {
        error(ws, ERR_BAD_WAKE_KIND, "bad wake kind", false);
      }
      // Nothing to send it with: accepted and dropped, as on an AWS relay
      // deployed without push credentials.
      return;
    }

    // Anything else is opaque. Hand it to the other side of the sender's room.
    if (!seat) {
      // "Retryable" keeps the clients' behaviour identical to the AWS relay,
      // where this also covers an index that has not caught up yet.
      error(ws, ERR_NOT_JOINED, "join first", true);
      return;
    }
    const peer = this.holder(seat.pair, otherRole(seat.role));
    if (!peer) {
      send(ws, peerStatus(false));
      return;
    }
    if (!send(peer, raw)) {
      // The peer's socket is gone. Drop it, and tell the sender the room is empty.
      peer.serializeAttachment(null);
      closeQuietly(peer, CLOSE_GOING_AWAY, "gone");
      send(ws, peerStatus(false));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean): Promise<void> {
    this.leave(ws);
    // 1005 and 1006 are reserved and cannot be sent back.
    closeQuietly(ws, code === 1005 || code === 1006 ? CLOSE_NORMAL : code, "closed");
  }

  async webSocketError(ws: WebSocket, _err: unknown): Promise<void> {
    this.leave(ws);
  }

  private join(ws: WebSocket, role: unknown, pair: unknown): void {
    if ((role !== ROLE_HOST && role !== ROLE_PHONE) || typeof pair !== "string" || !PAIR_RE.test(pair)) {
      error(ws, ERR_BAD_JOIN, "bad join", false);
      return;
    }
    const current = seatOf(ws);
    if (current && (current.pair !== pair || current.role !== role)) {
      // Moving to another seat: leave the old one the way a disconnect would.
      this.leave(ws);
    }
    // The newest connection takes the seat. A suspended or force-quit app leaves
    // its socket open for minutes, and refusing the reopened app until then would
    // lock its owner out. The displaced socket's seat is cleared before it is
    // closed, so its close cannot report the room empty.
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      if (holds(seatOf(other), pair, role)) {
        other.serializeAttachment(null);
        closeQuietly(other, CLOSE_GOING_AWAY, "displaced by a newer connection");
      }
    }
    ws.serializeAttachment({ pair, role } satisfies Seat);
    send(ws, JSON.stringify({ t: "$joined" }));
    const peer = this.holder(pair, otherRole(role));
    if (peer) {
      send(ws, peerStatus(true));
      send(peer, peerStatus(true));
    }
    console.log(`join pair=${redact(pair)} role=${role} peer=${Boolean(peer)}`);
  }

  // Give up this socket's seat and, if it still held one, tell the peer.
  private leave(ws: WebSocket): void {
    const seat = seatOf(ws);
    if (!seat) return;
    ws.serializeAttachment(null);
    const peer = this.holder(seat.pair, otherRole(seat.role));
    if (peer) send(peer, peerStatus(false));
    console.log(`leave pair=${redact(seat.pair)} role=${seat.role}`);
  }

  private holder(pair: string, role: Role): WebSocket | null {
    for (const ws of this.ctx.getWebSockets()) {
      if (holds(seatOf(ws), pair, role)) return ws;
    }
    return null;
  }
}

function seatOf(ws: WebSocket): Seat {
  return (ws.deserializeAttachment() as Seat) ?? null;
}

function holds(seat: Seat, pair: string, role: Role): boolean {
  return seat !== null && seat.pair === pair && seat.role === role;
}

function peerStatus(online: boolean): string {
  return JSON.stringify({ t: "$peer", online });
}

function send(ws: WebSocket, text: string): boolean {
  try {
    ws.send(text);
    return true;
  } catch {
    return false;
  }
}

function error(ws: WebSocket, code: string, m: string, retryable: boolean): void {
  send(ws, JSON.stringify({ t: "$error", code, m, retryable }));
}

function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closing or closed.
  }
}
