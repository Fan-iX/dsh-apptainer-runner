// Tests for the tool: the permission table, the argv it produces, the output
// contract the pipeline enforces, and — when opted in — one real container run.
//
//   npm test        (needs `npm run setup` once, for the SDK link)
//
// The container tests stay skipped unless DSH_APPTAINER_TEST_IMAGE names a .sif,
// so the suite is hermetic by default:
//
//   DSH_APPTAINER_TEST_IMAGE=/abs/path/alpine.sif npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { apply, buildArgv, Config, mergePermissions, resolvePathPermission } from '../src/index.ts'

const WS = '/home/fanix/projects/dsh-apptainer'
const dir = () => mkdtempSync(join(tmpdir(), 'bind-'))

const run = (permissions = {}, args = {}) =>
  buildArgv({
    apptainer: '/usr/bin/apptainer',
    image: '/images/alpine.sif',
    workspaceRoot: WS,
    permissions: mergePermissions(permissions),
    args: { image: '/images/alpine.sif', command: 'true', ...args },
  })

// --- the permission table ---------------------------------------------------

test('rejects a relative key', () => {
  assert.throws(() => mergePermissions({ relative: 'ro' }), /must be an absolute host path/)
})

test('rejects an unknown value', () => {
  assert.throws(() => mergePermissions({ '/data': 'rw' }), /must be false, true or "ro"/)
})

test('a bare key means read-only, so read access needs no fallback restated', () => {
  // YAML parses a bare `key:` as null rather than undefined, so the shorthand
  // only works when null is accepted too.
  assert.equal(mergePermissions({ '/data': null })['/data'], 'ro')
  assert.equal(mergePermissions({ '/data': 'ro' })['/data'], 'ro')
  assert.equal(mergePermissions({})['*'], false, 'the shipped fallback mounts nothing')
})

test('the shipped defaults are an empty allowlist behind one false fallback', () => {
  assert.deepEqual(mergePermissions({}), { '*': false })
  assert.deepEqual(mergePermissions({ '*': 'ro' }), { '*': 'ro' })
})

test('the fallback decides an unmentioned path', () => {
  assert.equal(resolvePathPermission({ '*': 'ro' }, '/anywhere'), 'ro')
  assert.equal(resolvePathPermission({}, '/anywhere'), false)
})

test('the longest matching key wins', () => {
  const table = { '*': 'ro', '/data': 'ro', '/data/write': true }
  assert.equal(resolvePathPermission(table, '/data/read/file'), 'ro')
  assert.equal(resolvePathPermission(table, '/data/write/file'), true)
})

test('a shared prefix is not a match', () => {
  assert.equal(resolvePathPermission({ '*': false, '/data': true }, '/database'), false)
})

test('home and tmp are ordinary host paths', () => {
  assert.equal(resolvePathPermission({ '*': false, '/tmp': 'ro' }, '/tmp'), 'ro')
  assert.equal(resolvePathPermission({ '*': false, '/home': true }, '/home/fanix'), true)
})

// --- the argv, which is the boundary ----------------------------------------

test('mounts the workspace read-write at the neutral path, not its host path', () => {
  const argv = run()
  assert.ok(argv.includes(`${WS}:/work:rw`))
  assert.ok(!argv.includes(`${WS}:${WS}:rw`), 'a host path would resurrect /home/<user> in the container')
})

test('starts isolated with the workspace as the only implicit mount', () => {
  const argv = run()
  assert.ok(argv.includes('--containall'))
  assert.ok(argv.includes('--writable-tmpfs'))
  assert.ok(!argv.includes('--no-home'))
  assert.ok(!argv.includes('--no-mount'))
  assert.ok(argv.includes(`${WS}:/work:rw`))
})

test('home, tmp and dev are mounted only when requested and allowed', () => {
  const argv = run(
    { '*': false, '/home/fanix': 'ro', '/tmp': 'ro', '/dev': 'ro' },
    { binds: [{ source: '/home/fanix' }, { source: '/tmp' }, { source: '/dev' }] },
  )
  assert.ok(argv.includes('/home/fanix:/home/fanix:ro'))
  assert.ok(argv.includes('/tmp:/tmp:ro'))
  assert.ok(argv.includes('/dev:/dev:ro'))
  assert.ok(!argv.includes('--no-home'))
  assert.ok(!argv.includes('--no-mount'))
})

test('an unmentioned bind source is not mounted', () => {
  const source = dir()
  assert.ok(!run({}, { binds: [{ source }] }).some(a => a.includes(source)))
})

test('"ro" mounts read-only and true mounts read-write', () => {
  const source = dir()
  assert.ok(run({ [source]: 'ro' }, { binds: [{ source }] }).includes(`${source}:${source}:ro`))
  assert.ok(run({ [source]: true }, { binds: [{ source }] }).includes(`${source}:${source}:rw`))
})

test('the fallback mounts an unmentioned source read-only', () => {
  const source = dir()
  assert.ok(run({ '*': 'ro' }, { binds: [{ source }] }).includes(`${source}:${source}:ro`))
})

test('a specific key overrides the fallback', () => {
  const source = dir()
  assert.ok(!run({ '*': 'ro', [source]: false }, { binds: [{ source }] }).some(a => a.includes(source)))
})

test('binds accept a distinct container target', () => {
  const source = dir()
  assert.ok(run({ [source]: 'ro' }, { binds: [{ source, target: '/data' }] }).includes(`${source}:/data:ro`))
})

test('rejects a relative or missing bind source', () => {
  assert.throws(() => run({}, { binds: [{ source: 'relative/dir' }] }), /absolute path/)
  assert.throws(() => run({}, { binds: [{ source: '/nonexistent/path' }] }), /does not exist/)
})

test('runs the command through a shell inside the image', () => {
  const argv = run({}, { command: 'make test' })
  assert.deepEqual(argv.slice(-3), ['/bin/sh', '-c', 'make test'])
  assert.equal(argv.at(-4), '/images/alpine.sif')
})

// --- the output contract ----------------------------------------------------
// The pipeline validates every successful value against `output.schema` and
// throws `ToolOutputError` on a violation, so a schema that refuses a value the
// body actually returns replaces the report with an opaque failure. A killed
// child — timeout, caller abort, spawn error — reports `exitCode: null`.

/**
 * Resolve a raw config through the real schema, so volatile fields arrive as the
 * `Volatile<T>` references `apply` reads with `.get()`.
 */
const resolved = (config = {}) => new Config(config)

/** A minimal job registry: it starts the spec's producer, waits, and exposes reads/removal. */
const makeJobs = () => {
  const started = []
  const entryOf = (id) => started.find(entry => entry.id === id)
  return {
    started,
    start(spec) {
      const id = `job-${started.length + 1}`
      const entry = { id, spec, hooks: undefined, removed: false, killed: undefined }
      started.push(entry)
      entry.hooks = spec.run({ id, append() {}, updateProgress() {} })
      return id
    },
    wait(id, timeoutMs, owner, signal) {
      const entry = entryOf(id)
      const settled = entry.hooks.done.then(outcome => ({
        id, status: outcome.status, detail: outcome.detail, exitCode: outcome.exitCode,
      }))
      if (timeoutMs <= 0) return settled
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ id, status: 'running' }), timeoutMs)
        const onAbort = () => { clearTimeout(timer); reject(signal.reason) }
        if (signal?.aborted) { onAbort(); return }
        signal?.addEventListener('abort', onAbort, { once: true })
        settled.then(
          (view) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(view) },
          (error) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(error) },
        )
      })
    },
    read(id) {
      const entry = entryOf(id)
      const chunks = []
      for (const source of entry.spec.output) {
        const read = source.read(0)
        if (read.text.length > 0) chunks.push({ at: 0, text: read.text, channel: source.channel })
      }
      return { chunks, lossy: false, job: { output: { total: 0, earliest: 0 } } }
    },
    kill(id, owner, reason) {
      const entry = entryOf(id)
      entry.killed = reason
      entry.hooks.cancel(reason)
      return 'requested'
    },
    remove(id) {
      entryOf(id).removed = true
    },
  }
}

/** Register the tool against a throwaway context and return its definition. */
const definition = (config = {}, jobs) => {
  let registered
  apply({
    tools: { register: (value) => { registered = value } },
    get: (name) => name === 'jobs' ? jobs : undefined,
    inject: (names, callback) => {
      if (jobs !== undefined) {
        callback({
          jobs,
          effect: (register) => {
            const dispose = register()
            return () => { if (typeof dispose === 'function') dispose() }
          },
        })
      }
    },
  }, resolved(config))
  return registered
}

/** The JSON Schema the pipeline actually enforces on a successful value. */
const enforcedOutput = (config = {}, jobs) => valueSchemaSpecToJsonSchema(definition(config, jobs).output.schema)

const value = (overrides = {}) => ({
  exitCode: 0, signal: null, stdout: '', stderr: '', workspace: WS,
  timedOut: false, aborted: false, timeoutMs: 0,
  truncated: false, stdoutTruncated: false, stderrTruncated: false, ...overrides,
})

test('the output schema accepts a killed run, which reports exitCode null', () => {
  // Without this the timeout, abort and spawn-error paths all fail validation.
  assert.deepEqual(validateJsonSchemaValue(enforcedOutput(), value({ exitCode: null, timedOut: true }), 'value'), [])
})

test('the output schema still accepts a normal exit code', () => {
  assert.deepEqual(validateJsonSchemaValue(enforcedOutput(), value({ exitCode: 0 }), 'value'), [])
})

test('the output schema rejects a value the tool never returns', () => {
  assert.ok(validateJsonSchemaValue(enforcedOutput(), value({ exitCode: '0' }), 'value').length > 0)
})

test('the render explains a timeout once the value is accepted', () => {
  const tool = definition()
  const text = tool.output.render({}, value({ exitCode: null, timedOut: true, timeoutMs: 500 }))[0].text
  assert.match(text, /timed out after 500ms/)
  assert.match(text, /exit code: null/)
})

test('env is an open object, so the model cannot pass a bare string', () => {
  const env = definition().parameters.properties.env
  assert.equal(env.type, 'object')
  assert.equal(env.additionalProperties, true)
})

test('the tool advertises the per-call timeout', () => {
  const timeout = definition().parameters.properties.timeoutMs
  assert.equal(timeout.type, 'number')
})

// --- a real container, only when one is named -------------------------------

const IMAGE = process.env.DSH_APPTAINER_TEST_IMAGE
const apptainer = IMAGE === undefined
  ? undefined
  : spawnSync('sh', ['-c', 'command -v apptainer || command -v singularity'], { encoding: 'utf8' }).stdout?.trim()
const containerSkip = IMAGE === undefined
  ? 'set DSH_APPTAINER_TEST_IMAGE to a .sif to run the container tests'
  : apptainer === undefined || apptainer === '' ? 'no apptainer or singularity binary on PATH' : probeSkip()

/**
 * Why Apptainer cannot run here, or false when it can.
 *
 * Apptainer needs an unprivileged user namespace, which the DSH file sandbox
 * denies — the plugin spawns it from the unsandboxed Host process for exactly
 * that reason. Probing once turns a sandboxed `npm test` into a skip with the
 * real reason instead of five confusing failures.
 * @returns The skip reason, or false when Apptainer starts.
 */
function probeSkip() {
  const probe = spawnSync(apptainer, ['exec', IMAGE, 'true'], { encoding: 'utf8' })
  if (probe.status === 0) return false
  const reason = `${probe.stderr ?? ''}`.split('\n').map(line => line.trim()).filter(line => line.startsWith('ERROR')).join(' ').replace(/\u001b\[\d+m/g, '')
  return `Apptainer cannot start in this environment${reason === '' ? '' : ` (${reason})`}; run the container tests outside the sandbox, or exercise them through the apptainer_run tool`
}

/** A minimal local subprocess service: Node spawn plus collect-mode readers. */
const makeSubprocess = () => ({
  spawn(spec) {
    const child = spawn(spec.argv[0], spec.argv.slice(1), {
      cwd: spec.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(spec.signal === undefined ? {} : { signal: spec.signal }),
    })
    const collect = (stream, mode) => {
      const chunks = []
      stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      return {
        readFrom() {
          const all = Buffer.concat(chunks)
          const lossy = all.length > mode.maxBytes
          let spillPath
          if (lossy && mode.spill !== undefined && all.length <= mode.spill.maxBytes) {
            spillPath = join(mkdtempSync(join(tmpdir(), 'spill-')), 'stream.log')
            writeFileSync(spillPath, all)
          }
          return {
            text: all.subarray(Math.max(0, all.length - mode.maxBytes)).toString('utf8'),
            nextOffset: all.length,
            lossy,
            ...(spillPath === undefined ? {} : { spillPath }),
          }
        },
      }
    }
    return {
      collected: {
        stdout: collect(child.stdout, spec.stdio.stdout),
        stderr: collect(child.stderr, spec.stdio.stderr),
      },
      done: new Promise((resolve, reject) => {
        child.on('error', (error) => { if (error.name !== 'AbortError') reject(error) })
        child.on('close', (code, signal) => resolve({ exitCode: code, signal }))
      }),
      terminate: () => child.kill(),
      waitForExit: async () => true,
    }
  },
})

const execute = async (config, args, cwd = WS, jobs) => {
  let registered
  apply({
    tools: { register: (value) => { registered = value } },
    sandboxPolicy: { resolve: () => ({ workspaceRoot: WS }) },
    subprocess: makeSubprocess(),
    get: (name) => name === 'jobs' ? jobs : undefined,
    inject: (names, callback) => {
      if (jobs !== undefined) {
        callback({
          jobs,
          effect: (register) => {
            const dispose = register()
            return () => { if (typeof dispose === 'function') dispose() }
          },
        })
      }
    },
  }, resolved(config))
  const exec = { agent: { session: { header: { cwd } } }, callId: 'test-call', signal: undefined }
  return { value: await registered.execute(args, exec) }
}

/** Register the plugin and return its `apptainer_binds` tool. */
const bindTool = (config) => {
  const tools = []
  apply({
    tools: { register: (value) => { tools.push(value) } },
    sandboxPolicy: { resolve: () => ({ workspaceRoot: WS }) },
    subprocess: makeSubprocess(),
    get: () => undefined,
    inject: () => {},
  }, resolved(config))
  return tools.find(tool => tool.name === 'apptainer_binds')
}

test('apptainer_binds reports the effective table and resolves a path', async () => {
  const tool = bindTool({ permissions: { '*': false, '/mnt/d': 'ro', '/srv': true, '/blocked': false } })
  assert.ok(tool !== undefined, 'the plugin must register the listing tool')
  const value = await tool.execute({ path: '/mnt/d/sub' }, { signal: undefined })
  assert.equal(value.fallback, false)
  assert.deepEqual(value.paths, [
    { path: '/mnt/d', access: 'ro' },
    { path: '/srv', access: true },
    { path: '/blocked', access: false },
  ])
  assert.deepEqual(value.query, { path: '/mnt/d/sub', access: 'ro' })
  const text = tool.output.render({}, value)[0].text
  assert.match(text, /\/mnt\/d: read-only/)
  assert.match(text, /Other paths: not mounted/)
})

test('apptainer_binds honors the * fallback and rejects relative queries', async () => {
  const tool = bindTool({ permissions: { '*': 'ro' } })
  const value = await tool.execute({}, { signal: undefined })
  assert.equal(value.fallback, 'ro')
  assert.equal(value.query, undefined)
  await assert.rejects(tool.execute({ path: 'relative' }, { signal: undefined }), /absolute host path/)
  const text = tool.output.render({}, value)[0].text
  assert.match(text, /Other paths: read-only/)
})

test('a real run reports exit 0 and satisfies the declared schema', { skip: containerSkip }, async () => {
  const { value } = await execute({ allowImages: [IMAGE] }, { image: IMAGE, command: 'echo hello' })
  assert.equal(value.exitCode, 0)
  assert.match(value.stdout, /hello/)
  assert.deepEqual(validateJsonSchemaValue(enforcedOutput({ allowImages: [IMAGE] }), value, 'value'), [])
})

test('a timed-out run stays schema-valid instead of failing the call', { skip: containerSkip }, async () => {
  const config = { allowImages: [IMAGE] }
  const { value } = await execute(config, { image: IMAGE, command: 'sleep 30', timeoutMs: 500 })
  assert.equal(value.timedOut, true)
  assert.equal(value.timeoutMs, 500)
  // Apptainer may translate the termination signal into 143 instead of dying
  // by signal; both are valid exit facts for a timed-out run.
  assert.ok(value.exitCode === null || value.exitCode === 143, `unexpected exit code ${String(value.exitCode)}`)
  assert.deepEqual(validateJsonSchemaValue(enforcedOutput(config), value, 'value'), [], 'the timeout report must survive validation')
})

test('a zero timeout runs a real container without a wall-clock limit', { skip: containerSkip }, async () => {
  const config = { allowImages: [IMAGE] }
  const { value } = await execute(config, { image: IMAGE, command: 'sleep 2; echo long done', timeoutMs: 0 })
  assert.equal(value.timedOut, false)
  assert.equal(value.exitCode, 0)
  assert.match(value.stdout, /long done/)
  assert.deepEqual(validateJsonSchemaValue(enforcedOutput(config), value, 'value'), [])
})

/** A fake apptainer that sleeps, so the timeout paths need no container. */
const fakeApptainer = (work, seconds) => {
  const bin = join(work, 'fake-apptainer')
  writeFileSync(bin, `#!/bin/sh\nsleep ${seconds}\necho finished\n`)
  chmodSync(bin, 0o755)
  return bin
}

test('timeoutMs: 0 lets a long run finish', async () => {
  const work = dir()
  const apptainer = fakeApptainer(work, 2)
  const image = join(work, 'fake.sif')
  writeFileSync(image, '')
  const { value } = await execute(
    { apptainerPath: apptainer, allowImages: [image] },
    { image, command: 'ignored', timeoutMs: 0 },
    work,
  )
  assert.equal(value.timedOut, false)
  assert.equal(value.exitCode, 0)
  assert.match(value.stdout, /finished/)
})

test('a positive timeoutMs still caps a long run', async () => {
  const work = dir()
  const apptainer = fakeApptainer(work, 2)
  const image = join(work, 'fake.sif')
  writeFileSync(image, '')
  const { value } = await execute(
    { apptainerPath: apptainer, allowImages: [image] },
    { image, command: 'ignored', timeoutMs: 200 },
    work,
  )
  assert.equal(value.timedOut, true)
  assert.equal(value.exitCode, null)
})

test('large output keeps a tail and names the full-stream spill file', async () => {
  const work = dir()
  const apptainer = join(work, 'fake-apptainer')
  writeFileSync(apptainer, '#!/bin/sh\nyes x | head -c 200000\n')
  chmodSync(apptainer, 0o755)
  const image = join(work, 'fake.sif')
  writeFileSync(image, '')
  const { value } = await execute(
    { apptainerPath: apptainer, allowImages: [image] },
    { image, command: 'ignored' },
    work,
  )
  assert.equal(value.stdoutTruncated, true)
  assert.ok(value.stdoutSpillPath, 'the full stream must be recoverable')
  assert.equal(readFileSync(value.stdoutSpillPath).length, 200_000)
  const rendered = definition({ apptainerPath: apptainer, allowImages: [image] }).output.render({}, value)[0].text
  assert.match(rendered, /\[output truncated; full output: /)
})

test('run_in_background is advertised only with a job registry', () => {
  assert.equal(definition().parameters.properties.run_in_background, undefined)
  const jobs = makeJobs()
  assert.equal(definition({}, jobs).parameters.properties.run_in_background.type, 'boolean')
})

test('the background result satisfies the job-aware schema', () => {
  const jobs = makeJobs()
  assert.deepEqual(validateJsonSchemaValue(enforcedOutput({}, jobs), { kind: 'background', jobId: 'job-1' }, 'value'), [])
})

test('job_kill maps to the apptainer process termination', async () => {
  const work = dir()
  const apptainer = fakeApptainer(work, 10)
  const image = join(work, 'fake.sif')
  writeFileSync(image, '')
  const jobs = makeJobs()
  const { value } = await execute(
    { apptainerPath: apptainer, allowImages: [image] },
    { image, command: 'ignored', run_in_background: true },
    work,
    jobs,
  )
  assert.equal(value.kind, 'background')
  const started = jobs.started[0]
  started.hooks.cancel('stop')
  const outcome = await started.hooks.done
  assert.equal(outcome.status, 'killed')
})

test('a real foreground timeout promotes to a background job', { skip: containerSkip }, async () => {
  const jobs = makeJobs()
  const { value } = await execute(
    { allowImages: [IMAGE] },
    { image: IMAGE, command: 'sleep 2; echo promoted done', timeoutMs: 500 },
    WS,
    jobs,
  )
  assert.equal(value.kind, 'promoted')
  assert.equal(jobs.started.length, 1)
  const outcome = await jobs.started[0].hooks.done
  assert.equal(outcome.status, 'completed')
  assert.match(jobs.started[0].spec.output[0].read(0).text, /promoted done/)
})

test('a background run with a real image is registered as a job', { skip: containerSkip }, async () => {
  const jobs = makeJobs()
  const { value } = await execute(
    { allowImages: [IMAGE] },
    { image: IMAGE, command: 'sleep 1; echo bg done', run_in_background: true },
    WS,
    jobs,
  )
  assert.equal(value.kind, 'background')
  assert.equal(jobs.started.length, 1)
  const outcome = await jobs.started[0].hooks.done
  assert.equal(outcome.status, 'completed')
  assert.match(jobs.started[0].spec.output[0].read(0).text, /bg done/)
})

test('a foreground timeout promotes the run to a background job', async () => {
  const work = dir()
  const apptainer = join(work, 'fake-apptainer')
  writeFileSync(apptainer, '#!/bin/sh\necho started\nsleep 1\necho finished\n')
  chmodSync(apptainer, 0o755)
  const image = join(work, 'fake.sif')
  writeFileSync(image, '')
  const jobs = makeJobs()
  const { value } = await execute(
    { apptainerPath: apptainer, allowImages: [image] },
    { image, command: 'ignored', timeoutMs: 200 },
    work,
    jobs,
  )
  assert.equal(value.kind, 'promoted')
  assert.equal(value.jobId, 'job-1')
  assert.equal(value.timeoutMs, 200)
  assert.match(value.output, /started/)
  const outcome = await jobs.started[0].hooks.done
  assert.equal(outcome.status, 'completed')
  assert.match(jobs.started[0].spec.output[0].read(0).text, /finished/)
})

test('a foreground call that finishes within its timeout stays foreground', async () => {
  const work = dir()
  const apptainer = fakeApptainer(work, 1)
  const image = join(work, 'fake.sif')
  writeFileSync(image, '')
  const jobs = makeJobs()
  const { value } = await execute(
    { apptainerPath: apptainer, allowImages: [image] },
    { image, command: 'ignored', timeoutMs: 5000 },
    work,
    jobs,
  )
  assert.equal(value.kind, undefined)
  assert.equal(value.exitCode, 0)
  assert.match(value.stdout, /finished/)
  assert.equal(jobs.started[0].removed, true)
})

test('a job-backed foreground call without a timeout waits for completion', async () => {
  const work = dir()
  const apptainer = fakeApptainer(work, 1)
  const image = join(work, 'fake.sif')
  writeFileSync(image, '')
  const jobs = makeJobs()
  const { value } = await execute(
    { apptainerPath: apptainer, allowImages: [image] },
    { image, command: 'ignored' },
    work,
    jobs,
  )
  assert.equal(value.kind, undefined)
  assert.equal(value.exitCode, 0)
  assert.match(value.stdout, /finished/)
  assert.equal(jobs.started[0].removed, true)
})

test('the promoted result satisfies the job-aware schema and render', () => {
  const jobs = makeJobs()
  const result = { kind: 'promoted', jobId: 'job-1', timeoutMs: 200, output: 'started\n' }
  assert.deepEqual(validateJsonSchemaValue(enforcedOutput({}, jobs), result, 'value'), [])
  const text = definition({}, jobs).output.render({}, result)[0].text
  assert.match(text, /still running after 200ms; moved to background job job-1/)
  assert.match(text, /started/)
})

test('run_in_background registers an apptainer job and returns its id', async () => {
  const work = dir()
  const apptainer = fakeApptainer(work, 1)
  const image = join(work, 'fake.sif')
  writeFileSync(image, '')
  const jobs = makeJobs()
  const { value } = await execute(
    { apptainerPath: apptainer, allowImages: [image] },
    { image, command: 'ignored', run_in_background: true },
    work,
    jobs,
  )
  assert.equal(value.kind, 'background')
  assert.equal(value.jobId, 'job-1')
  assert.equal(jobs.started.length, 1)
  const started = jobs.started[0]
  assert.equal(started.spec.kind, 'apptainer')
  const outcome = await started.hooks.done
  assert.equal(outcome.status, 'completed')
  const stdout = started.spec.output[0].read(0)
  assert.match(stdout.text, /finished/)
})

// --- the settings page contract ---------------------------------------------
// The Host builds a plugin's settings form from its VOLATILE fields only, and
// leaves a config with none out of `settings.describe()` entirely. A namespace
// the Host does not serve never reaches the browser half, so `whileServed` never
// fires and the row shows no Configure control at all. Every field the page
// edits must therefore be volatile.

/** The serialized schema node for one root field, following the uid indirection. */
const fieldNode = (name) => {
  const json = Config.toJSON()
  const root = json.refs[String(json.uid)]
  const entry = root.dict[name]
  return typeof entry === 'number' ? json.refs[String(entry)] : entry
}

test('every field the settings page edits is volatile', () => {
  for (const name of ['apptainerPath', 'allowImages', 'allowFakeroot', 'permissions']) {
    assert.equal(fieldNode(name).meta?.volatile, true, `${name} must be volatile or the namespace is never served`)
  }
})

test('the permissions schema rejects a mount decision the plugin cannot read', () => {
  // The Host validates a write against this schema, so a bad value is refused on
  // the settings page instead of failing plugin load on the next restart.
  for (const accepted of [{ '*': 'ro' }, { '/srv/data': true }, { '/srv/data': false }, { '/data': null }, {}]) {
    assert.doesNotThrow(() => new Config({ permissions: accepted }), `${JSON.stringify(accepted)} must be accepted`)
  }
  for (const rejected of [{ '/data': 'rw' }, { '/data': 'true' }, 'nope', 42]) {
    assert.throws(() => new Config({ permissions: rejected }), `${JSON.stringify(rejected)} must be rejected`)
  }
})

test('a permissions override merges over the deployment defaults', () => {
  const merged = mergePermissions(new Config({ permissions: { '/srv/data': true } }).permissions.get())
  assert.deepEqual(merged, { '*': false, '/srv/data': true })
})
