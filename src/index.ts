import * as core from '@actions/core'
import * as exec from '@actions/exec'
import { appendFile, readFile, writeFile, mkdtemp, mkdir, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { parse as parseYaml } from 'yaml'

type Build = { name: string; context?: string; dockerfile?: string; target?: string; args?: Record<string, string> }
type Preflight = { version: { id: string }; registry: string; images: Record<string, string>; bake: { group: { default: { targets: string[] } }; target: Record<string, { tags?: string[]; 'cache-from'?: string[]; 'cache-to'?: string[] }> } }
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
  let data: { message?: string; error?: { code?: string; message?: string; why?: string; fix?: string; link?: string; detail?: unknown }; globalErrors?: string[]; fieldErrors?: Record<string, string> }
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
    if (data.fieldErrors && typeof data.fieldErrors === 'object' && !Array.isArray(data.fieldErrors)) for (const [field, message] of Object.entries(data.fieldErrors)) core.error(`${field}: ${message}`)
    throw new Error(error?.message ?? data.message ?? `Upload API ${response.status} failed.`)
  }
  return data as T
}

async function main(): Promise<void> {
  const token = core.getInput('skramda_token', { required: true })
  core.setSecret(token)
  const api = (core.getInput('api_url') || 'https://skramda.dev/api/deploy/v1').replace(/\/+$/, '')
  const configPath = core.getInput('config_path') || 'skramda.yaml'
  const manifest = substituteEnv(await readFile(configPath, 'utf8'))
  const config = parseYaml(manifest) as { build?: Build[] }
  if (!Array.isArray(config?.build)) throw new Error(`${basename(configPath)} needs a build list.`)
  const sha = (await exec.getExecOutput('git', ['rev-parse', 'HEAD'], { silent: true })).stdout.trim()
  const dockerConfig = process.env.DOCKER_CONFIG || join(homedir(), '.docker')
  process.env.BUILDX_CONFIG ||= join(dockerConfig, 'buildx')
  const temp = await mkdtemp(join(tmpdir(), 'skramda-upload-'))
  process.env.DOCKER_CONFIG = join(temp, 'docker')
  await mkdir(process.env.DOCKER_CONFIG)
  let builder: string | undefined
  let bakeFile: string | undefined
  try {
    const started = Date.now()
    core.info('Calling upload preflight…')
    const pre = await post<Preflight>(`${api}/versions`, token, {
      commitSha: sha, manifest, transport: 'registry',
      ...(process.env.GITHUB_REPOSITORY ? { repository: process.env.GITHUB_REPOSITORY } : {}),
      ...(process.env.GITHUB_RUN_ID ? { workflowRunId: process.env.GITHUB_RUN_ID, workflowRunNumber: process.env.GITHUB_RUN_NUMBER || '' } : {}),
    })
    const id = pre.version?.id
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id) || !pre.registry || !pre.images || !pre.bake?.target) throw new Error('Upload API returned an invalid registry preflight.')
    const preflightSeconds = Math.round((Date.now() - started) / 1000)
    core.info(`Preflight OK: versionId=${id}, commit=${sha.slice(0, 7)}`)
    const images: string[] = []
    const digests: Record<string, string> = {}
    let failure: Error | undefined
    try {
      await exec.exec('docker', ['login', pre.registry, '--username', 'project', '--password-stdin'], { input: Buffer.from(token), silent: true })
      builder = `skramda-${process.env.GITHUB_RUN_ID || process.pid}-${process.env.GITHUB_RUN_ATTEMPT || id.slice(0, 8)}`
      await exec.exec('docker', ['buildx', 'create', '--name', builder, '--driver', 'docker-container', '--use'])
      for (const item of config.build) if (!pre.images[item.name] || pre.bake.target[item.name]?.tags?.[0] !== pre.images[item.name]) throw new Error(`Upload API did not return a build target for ${item.name}.`)
      if (process.env.GITHUB_ACTIONS !== 'true') for (const target of Object.values(pre.bake.target)) { delete target['cache-from']; delete target['cache-to'] }
      // shortcut: Bake resolves relative paths against its file, so keep the definition in the workspace.
      bakeFile = join(process.cwd(), `.skramda-bake-${id}.json`)
      await writeFile(bakeFile, JSON.stringify(pre.bake), { flag: 'wx' })
      const metadataFile = join(temp, 'metadata.json')
      let buildError: unknown
      try { await exec.exec('docker', ['buildx', 'bake', '-f', bakeFile, '--push', '--jobs=parallel=2', '--metadata-file', metadataFile]) }
      catch (error) { buildError = error }
      const metadata = await readFile(metadataFile, 'utf8').then((value) => JSON.parse(value) as Record<string, { 'containerimage.digest'?: string }>, () => ({} as Record<string, { 'containerimage.digest'?: string }>))
      for (const item of config.build) {
        const digest = metadata[item.name]?.['containerimage.digest']
        if (digest && /^sha256:[a-f0-9]{64}$/.test(digest)) { digests[item.name] = digest; images.push(pre.images[item.name]) }
      }
      if (buildError) throw buildError
      if (images.length !== config.build.length) throw new Error('Build did not return every image digest.')
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error))
    }
    core.info(`Calling upload complete (status=${failure ? 'failed' : 'success'}, images=${images.length})…`)
    const buildSeconds = Math.round((Date.now() - started) / 1000) - preflightSeconds
    const complete = await post<{ ok?: boolean; status?: string; deployable?: boolean }>(`${api}/versions/${id}/complete`, token, {
      status: failure ? 'failed' : 'success', images: digests,
      ...(failure ? { failureReason: failure.message } : {}),
    })
    core.setOutput('upload_id', id)
    core.setOutput('images', JSON.stringify(images))
    const deployable = complete.deployable === true || (complete.ok === true && !failure)
    core.setOutput('deployable', String(deployable))
    if (failure) throw failure
    if (!deployable || (complete.status && complete.status !== 'success')) throw new Error(`Upload not deployable (status=${complete.status ?? 'unknown'}).`)
    const prepareSeconds = Math.round((Date.now() - started) / 1000) - preflightSeconds - buildSeconds
    core.info(`Upload timing: preflight ${preflightSeconds}s, build/push ${buildSeconds}s, prepare ${prepareSeconds}s.`)
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `Upload: preflight ${preflightSeconds}s, build/push ${buildSeconds}s, prepare ${prepareSeconds}s.\n`)
    core.info('Upload complete: version ready to deploy.')
  } finally {
    if (builder) await exec.exec('docker', ['buildx', 'rm', builder], { silent: true, ignoreReturnCode: true }).catch(() => undefined)
    if (bakeFile) await rm(bakeFile, { force: true })
    await rm(temp, { recursive: true, force: true })
  }
}

main().catch((error) => core.setFailed(error instanceof Error ? error.message : String(error)))
