import * as core from '@actions/core'
import * as exec from '@actions/exec'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { parse as parseYaml } from 'yaml'

type Target = {
  context?: string
  dockerfile?: string
  target?: string
  args?: Record<string, string>
  tags?: string[]
  'cache-from'?: string[]
  'cache-to'?: string[]
}
type Bake = { group: { default: { targets: string[] } }; target: Record<string, Target> }
type Preflight = {
  version: { id: string }
  project?: string
  registry?: string | null
  bake?: Bake
  images?: Record<string, string>
}

const log = /^true$/i.test(core.getInput('debug')) ? core.info : core.debug

function substituteEnv(source: string): string {
  return source.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_match, name: string) => {
    const value = process.env[name]
    if (value === undefined) throw new Error(`Missing environment variable: ${name}`)
    if (value) core.setSecret(value)
    return value
  })
}

async function post<T>(url: string, token: string, body: unknown): Promise<T> {
  log(`→ POST ${url}`)
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(31 * 60_000),
  })
  const text = await response.text()
  log(`← ${response.status} ${response.statusText}`)
  let data: {
    message?: string
    error?: { code?: string; message?: string; why?: string; fix?: string; link?: string; detail?: unknown }
    globalErrors?: string[]
    fieldErrors?: Record<string, string>
  }
  try { data = text ? JSON.parse(text) : {} }
  catch { throw new Error(`Upload API returned invalid JSON (${response.status}): ${text.slice(0, 500)}`) }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Upload API returned invalid data (${response.status}).`)
  if (!response.ok) {
    const error = data.error
    if (error?.code) core.error(`[${error.code}] ${error.message ?? 'Upload failed'}`)
    if (error?.why) core.error(`Why: ${error.why}`)
    if (error?.fix) core.error(`Fix: ${error.fix}`)
    if (error?.link) core.error(error.link)
    if (error?.detail) core.error(JSON.stringify(error.detail))
    if (Array.isArray(data.globalErrors)) for (const message of data.globalErrors) core.error(message)
    if (data.fieldErrors && typeof data.fieldErrors === 'object' && !Array.isArray(data.fieldErrors)) {
      for (const [field, message] of Object.entries(data.fieldErrors)) core.error(`${field}: ${message}`)
    }
    throw new Error(error?.message ?? data.message ?? `Upload API ${response.status} failed.`)
  }
  return data as T
}

function legacyBake(manifest: string, images: Record<string, string> | undefined, configPath: string): Bake {
  const config = parseYaml(manifest) as { build?: { name: string; context?: string; dockerfile?: string; target?: string; args?: Record<string, string> }[] }
  if (!Array.isArray(config?.build)) throw new Error(`${configPath} needs a build list.`)
  const target: Record<string, Target> = {}
  for (const item of config.build) {
    const tag = images?.[item.name]
    if (!tag) throw new Error(`Upload API did not return an image for ${item.name}.`)
    const cache = `type=gha,scope=skramda-${item.name}`
    target[item.name] = {
      context: item.context ?? '.', dockerfile: item.dockerfile ?? 'Dockerfile', tags: [tag],
      'cache-from': [cache], 'cache-to': [`${cache},mode=max,ignore-error=true`],
      ...(item.target ? { target: item.target } : {}), ...(item.args ? { args: item.args } : {}),
    }
  }
  return { group: { default: { targets: config.build.map((item) => item.name) } }, target }
}

async function saveArchive(images: string[], path: string): Promise<void> {
  const docker = spawn('docker', ['save', ...images], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = new Promise<void>((resolve, reject) => {
    docker.once('error', reject)
    docker.once('close', (code) => code === 0 ? resolve() : reject(new Error(`docker save failed (${code}).`)))
  })
  if (!docker.stdout) throw new Error('docker save did not provide an output stream.')
  await Promise.all([exited, pipeline(docker.stdout, createGzip({ level: 1 }), createWriteStream(path))])
}

async function main(): Promise<void> {
  const token = core.getInput('skramda_token', { required: true })
  core.setSecret(token)
  const api = (core.getInput('api_url') || 'https://skramda.dev/api/deploy/v1').replace(/\/+$/, '')
  const configPath = core.getInput('config_path') || 'skramda.yaml'
  const sha = process.env.GITHUB_SHA || (await exec.getExecOutput('git', ['rev-parse', 'HEAD'], { silent: true })).stdout.trim()
  const manifest = substituteEnv(await readFile(configPath, 'utf8'))
  log(`Using manifest ${configPath}`)
  const originalDockerConfig = process.env.DOCKER_CONFIG || join(homedir(), '.docker')
  process.env.BUILDX_CONFIG ||= join(originalDockerConfig, 'buildx')
  const temp = await mkdtemp(join(tmpdir(), 'skramda-upload-'))
  process.env.DOCKER_CONFIG = join(temp, 'docker')
  await mkdir(process.env.DOCKER_CONFIG)
  let bakeFile: string | undefined
  let builder: string | undefined
  const started = Date.now()

  try {
    core.info('Calling upload preflight…')
    const pre = await post<Preflight>(`${api}/versions`, token, {
      commitSha: sha, manifest, transport: 'registry',
      ...(process.env.GITHUB_REPOSITORY ? { repository: process.env.GITHUB_REPOSITORY } : {}),
      ...(process.env.GITHUB_RUN_ID ? { workflowRunId: process.env.GITHUB_RUN_ID, workflowRunNumber: process.env.GITHUB_RUN_NUMBER || '' } : {}),
    })
    const id = pre.version?.id
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Upload API did not return a valid version ID.')
    core.info(`Preflight OK: versionId=${id}, project=${pre.project ?? 'unknown'}, commit=${sha.slice(0, 7)}`)
    let imageReferences: string[] = []

    const bake = pre.bake ?? legacyBake(manifest, pre.images, configPath)
    if (!bake.target || typeof bake.target !== 'object' || Array.isArray(bake.target)) throw new Error('Upload API returned invalid build targets.')
    if (process.env.GITHUB_ACTIONS !== 'true') {
      for (const target of Object.values(bake.target)) {
        delete target['cache-from']
        delete target['cache-to']
      }
    }
    // shortcut: Bake resolves relative paths against its file, so keep the temporary definition in the project workspace.
    const file = join(process.cwd(), `.skramda-bake-${id}.json`)
    await writeFile(file, JSON.stringify(bake), { flag: 'wx' })
    bakeFile = file
    const count = Object.keys(bake.target).length
    const name = `skramda-${process.env.GITHUB_RUN_ID || process.pid}-${process.env.GITHUB_RUN_ATTEMPT || randomUUID().slice(0, 8)}`
    await exec.exec('docker', ['buildx', 'create', '--name', name, '--driver', 'docker-container', '--use'])
    builder = name

    if (pre.registry) {
      core.info(`Logging in to registry ${pre.registry}…`)
      await exec.exec('docker', ['login', pre.registry, '--username', 'project', '--password-stdin'], { input: Buffer.from(token), silent: true })
      let images: Record<string, string> = {}
      if (count > 0) {
        const metadataFile = join(temp, 'metadata.json')
        await exec.exec('docker', ['buildx', 'bake', '-f', bakeFile, '--push', '--metadata-file', metadataFile])
        const metadata = JSON.parse(await readFile(metadataFile, 'utf8')) as Record<string, { 'containerimage.digest'?: string }>
        images = Object.fromEntries(Object.entries(metadata).map(([name, value]) => [name, value['containerimage.digest']])) as Record<string, string>
        imageReferences = Object.values(bake.target).flatMap((target) => target.tags ?? [])
      }
      core.info(`Build and push: ${Math.round((Date.now() - started) / 1000)}s`)
      await post<unknown>(`${api}/versions/${id}/complete`, token, { images })
      core.info('Upload complete: version ready to deploy.')
    } else {
      core.info('Registry unavailable; using image archive upload.')
      if (count > 0) {
        await exec.exec('docker', ['buildx', 'bake', '-f', bakeFile, '--load'])
        const images = Object.values(pre.images ?? {})
        if (images.length !== count) throw new Error('Upload API returned the wrong number of archive images.')
        imageReferences = images
        const archive = join(temp, 'images.tar.gz')
        await saveArchive(images, archive)
        const args = ['--fail-with-body', '-sS', '-X', 'PUT', '-H', 'Content-Type: application/gzip', '-H', '@-', '--data-binary', `@${archive}`]
        if (process.env.SKRAMDA_ORIGIN_IP) args.push('--noproxy', '*', '--resolve', `skramda.dev:443:${process.env.SKRAMDA_ORIGIN_IP}`)
        args.push(`${api}/versions/${id}/image`)
        await exec.exec('curl', args, { input: Buffer.from(`Authorization: Bearer ${token}\n`), silent: true })
      }
    }
    const seconds = Math.round((Date.now() - started) / 1000)
    core.info(`Version prepared in ${seconds}s`)
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `Version ready after: ${seconds} s\n`)
    core.setOutput('upload_id', id)
    core.setOutput('images', JSON.stringify(imageReferences))
    core.setOutput('deployable', 'true')
  } finally {
    if (builder) await exec.exec('docker', ['buildx', 'rm', builder], { silent: true, ignoreReturnCode: true }).catch(() => undefined)
    if (bakeFile) await rm(bakeFile, { force: true })
    await rm(temp, { recursive: true, force: true })
  }
}

main().catch((error) => core.setFailed(error instanceof Error ? error.message : String(error)))
