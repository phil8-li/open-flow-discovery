// SHA-256 (FIPS 180-4) of a string's UTF-8 bytes, as lowercase hex. Plain JavaScript, so the same
// code runs in Node.js and in a browser page without a secure context, where Web Crypto is absent
// and always asynchronous. Used for integrity only: digests here are not signatures.
const K = new Uint32Array(64)
const START = new Uint32Array(8)
{
  // The first 32 bits of the fractional parts of the cube and square roots of the first primes.
  let count = 0
  for (let n = 2; count < 64; n++) {
    let prime = true
    for (let d = 2; d * d <= n; d++) if (n % d === 0) prime = false
    if (!prime) continue
    if (count < 8) START[count] = Math.floor((Math.sqrt(n) % 1) * 4294967296)
    K[count++] = Math.floor((Math.cbrt(n) % 1) * 4294967296)
  }
}

export function sha256(text) {
  const bytes = new TextEncoder().encode(text)
  const length = bytes.length
  const data = new Uint8Array(((length + 72) >> 6) << 6)
  data.set(bytes)
  data[length] = 0x80
  const view = new DataView(data.buffer)
  view.setUint32(data.length - 8, Math.floor(length / 536870912))
  view.setUint32(data.length - 4, (length << 3) >>> 0)
  const h = Uint32Array.from(START)
  const w = new Uint32Array(64)
  for (let at = 0; at < data.length; at += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(at + i * 4)
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]
      const y = w[i - 2]
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)
      w[i] = w[i - 16] + s0 + w[i - 7] + s1
    }
    let [a, b, c, d, e, f, g, k] = h
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const t1 = (k + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0
      k = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    h[0] += a
    h[1] += b
    h[2] += c
    h[3] += d
    h[4] += e
    h[5] += f
    h[6] += g
    h[7] += k
  }
  return Array.from(h, x => x.toString(16).padStart(8, '0')).join('')
}
