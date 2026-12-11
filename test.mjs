import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { test } from 'node:test'

const version = '11111111-1111-4111-8111-111111111111'
const digest = `sha256:${'a'.repeat(64)}`
const action = resolve('dist/index.js')

async function runUpload(registry, legacy = false) {
  const workspace = await mkdtemp(join(tmpdir(), 'skramda-action-test-'))
  const bin = join(workspace, 'bin')
  await mkdir(bin)
  await writeFile(join(workspace, 'skramda.yaml'), 'exposedPort: 80\ncontainers:\n  - name: web\n    image: web\n    port: 80\nbuild:\n  - name: web\n')
  await writeFile(join(bin, 'docker'), `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'login' && readFileSync(0, 'utf8') !== 'test-token') process.exit(2)
if (args[0] === 'save') process.stdout.write('archive')
if (args[0] === 'buildx' && args[1] === 'bake') {
  const bake = JSON.parse(readFileSync(args[args.indexOf('-f') + 1], 'utf8'))
  if (bake.target.web.tags[0] !== 'example/web:tag') process.exit(3)
  const index = args.indexOf('--metadata-file')
  if (index >= 0) writeFileSync(args[index + 1], JSON.stringify({ web: { 'containerimage.digest': '${digest}' } }))
}
`, { mode: 0o755 })

  let completed = false
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    assert.equal(req.headers.authorization, 'Bearer test-token')
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/versions' && req.method === 'POST') {
      assert.equal(JSON.parse(body).transport, 'registry')
      res.end(JSON.stringify({ version: { id: version }, registry: registry ? 'registry.example' : null, images: { web: 'example/web:tag' }, ...(legacy ? {} : { bake: { group: { default: { targets: ['web'] } }, target: { web: { context: '.', dockerfile: 'Dockerfile', tags: ['example/web:tag'] } } } }) }))
    } else if (req.url === `/api/versions/${version}/complete`) {
      assert.deepEqual(JSON.parse(body), { images: { web: digest } })
      completed = true
      res.end('{}')
    } else if (req.url === `/api/versions/${version}/image`) {
      assert.equal(gunzipSync(body).toString(), 'archive')
      completed = true
      res.end('{}')
    } else {
      res.statusCode = 404
      res.end('{}')
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [action], {
        cwd: workspace,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, INPUT_TOKEN: 'test-token', GITHUB_SHA: 'a'.repeat(40), GITHUB_ACTIONS: 'false', SKRAMDA_API: `http://127.0.0.1:${server.address().port}/api` },
      })
      let log = ''
      child.stdout.on('data', (data) => { log += data })
      child.stderr.on('data', (data) => { log += data })
      child.once('error', reject)
      child.once('close', (code) => resolve({ code, log }))
    })
    assert.equal(output.code, 0, output.log)
    assert.equal(completed, true)
    assert.equal((await readdir(workspace)).some((name) => name.startsWith('.skramda-bake-')), false)
  } finally {
    server.close()
    await rm(workspace, { recursive: true, force: true })
  }
}

test('registry upload completes with image digest', () => runUpload(true))
test('archive upload sends compressed Docker image', () => runUpload(false))
test('older servers without Bake configuration still upload', () => runUpload(false, true))
