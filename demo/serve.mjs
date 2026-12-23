#!/usr/bin/env node
// Serve the demo on this computer only: node demo/serve.mjs [port]. The page also works when you open
// demo/index.html from disk.
import {createServer} from 'node:http'
import {readFile} from 'node:fs/promises'
import {extname, join, normalize, sep} from 'node:path'

const root = import.meta.dirname
const TYPES = {'.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8'}

export const server = createServer(async (request, response) => {
  const send = (status, type, body) => {
    response.writeHead(status, {'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'"})
    response.end(request.method === 'HEAD' ? undefined : body)
  }
  try {
    if (request.method !== 'GET' && request.method !== 'HEAD') return send(405, TYPES['.txt'], 'Method not allowed')
    const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    const file = normalize(join(root, path.endsWith('/') ? `${path}index.html` : path))
    const type = TYPES[extname(file)]
    if (!file.startsWith(root + sep) || type === undefined) return send(404, TYPES['.txt'], 'Not found')
    send(200, type, await readFile(file))
  } catch {
    send(404, TYPES['.txt'], 'Not found')
  }
})

if (process.argv[1] === import.meta.filename) {
  const port = Number(process.argv[2] ?? 4173)
  server.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? `Port ${port} is in use. Try: node demo/serve.mjs ${port + 1}` : error.message)
    process.exitCode = 1
  })
  server.listen(port, '127.0.0.1', () => console.log(`Flow replay: http://localhost:${port}/`))
}
