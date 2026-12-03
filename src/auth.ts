// The relay credential check, shared by the Worker and the Durable Object.
//
// The Durable Object checks again what the Worker already checked: while a
// rotation propagates, a Worker still on the old version accepts the old
// credential, and the object must not record such a socket as admitted by the
// new one.

// The shortest credential accepted. deploy.sh generates 43 characters.
export const MIN_TOKEN_LENGTH = 32;

// Constant time, and over digests so the comparison does not reveal the length.
export async function credentialMatches(presented: string | null, token: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(presented ?? "")),
    crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${token}`)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}
