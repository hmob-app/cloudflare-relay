// The relay protocol, as the hmob host and the hmob app speak it.
//
// It must match the AWS relay byte for byte where a client looks: message types,
// error codes, the `retryable` flag and close codes. Nothing in the clients knows
// which relay it is talking to.
//
//   peer  -> relay  {"t":"join","role":"host"|"phone","pair":"<16 hex>"}
//   peer  -> relay  {"t":"ping"}                        answered, never forwarded
//   phone -> relay  {"t":"push-register","token":...}   push is not available here
//   host  -> relay  {"t":"push-wake","kind":...}        accepted and dropped
//   peer  -> relay  anything else: forwarded verbatim to the other peer
//
//   relay -> peer   {"t":"$joined"}
//   relay -> peer   {"t":"$peer","online":true|false}
//   relay -> peer   {"t":"$pong"}
//   relay -> peer   {"t":"$push","enabled":false}
//   relay -> peer   {"t":"$error","code":"...","m":"...","retryable":bool}
//
// Everything a peer forwards is sealed end to end by the two devices, so the
// relay only ever handles ciphertext.

export const ROLE_HOST = "host";
export const ROLE_PHONE = "phone";
export type Role = typeof ROLE_HOST | typeof ROLE_PHONE;

// "$" names the relay's own messages. A peer may never send one, which is how
// the devices tell relay chatter from each other's traffic on one socket.
export const RELAY_PREFIX = "$";

export const KEEPALIVE = "ping";
// The exact bytes every client sends as a keep-alive, and the reply. The runtime
// answers this pair itself without waking the Durable Object.
export const PING_TEXT = '{"t":"ping"}';
export const PONG_TEXT = '{"t":"$pong"}';

export const PUSH_REGISTER = "push-register";
export const PUSH_WAKE = "push-wake";

export const ERR_NOT_JSON = "not-json";
export const ERR_RESERVED_TYPE = "reserved-type";
export const ERR_NOT_JOINED = "not-joined";
export const ERR_PUSH_NOT_JOINED = "push-not-joined";
export const ERR_WAKE_NOT_JOINED = "wake-not-joined";
export const ERR_BAD_PUSH_TOKEN = "bad-push-token";
export const ERR_BAD_WAKE_KIND = "bad-wake-kind";
export const ERR_BAD_JOIN = "bad-join";

// A pair id is the first 16 hex digits of a SHA-256.
export const PAIR_RE = /^[0-9a-f]{16}$/;
export const PUSH_TOKEN_RE = /^[0-9a-fA-F]{64,200}$/;

// API Gateway's ceiling for one message. The host already keeps every message
// under it, so the same limit here keeps both relays interchangeable.
export const MAX_MESSAGE_BYTES = 128 * 1024;

// One person's devices: a host connection and a phone per paired device, with
// room for reconnects that overlap the sockets they replace.
export const MAX_SOCKETS = 64;

// Close codes the hmob host already explains to its user.
export const CLOSE_NORMAL = 1000;
export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_TOO_BIG = 1009;

export function otherRole(role: Role): Role {
  return role === ROLE_HOST ? ROLE_PHONE : ROLE_HOST;
}

// Enough to correlate two log lines, not enough to address a room.
export function redact(pair: string): string {
  return `${pair.slice(0, 4)}...`;
}
