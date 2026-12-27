/**
 * Decode one percent-encoded part (user, password, database) of a connection
 * URL. `URL` leaves these encoded, so a password of `p@ss` typed as `p%40ss`
 * reached the server as `p%40ss` and was refused. A stray `%` that is not an
 * escape makes `decodeURIComponent` throw; that value is used as typed.
 */
export function decodeUrlPart(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
