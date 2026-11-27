// GENERATED from src/index.ts by `npm run build` — edit the source, not this file.
// apptainer_run — run an Apptainer/Singularity image with a boundary equivalent to
// `workspace-write`, without switching the session to `danger-full-access`.
//
// Apptainer cannot start inside the DSH file sandbox: its `starter` needs an
// unprivileged user namespace and a mount-propagation call, and the Landlock
// launcher DSH wraps around every command denies both. The DSH host process is not
// wrapped by that launcher, so this plugin spawns Apptainer there instead, and the
// boundary comes from the argv built below: host `$HOME`, `/tmp` and `/etc` are
// hidden, only the session workspace is writable, and every other host path is
// opt-in through the `permissions` table.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
                                                            
import { defineTool } from '@deepseek-ai/dsh-tools'
                                                           
                                           
                                                                                          
                                                 
                                                                   
import Schema from '@deepseek-ai/schemastery'

/** How one host path may be mounted into the container. */
                                                

/** Path-keyed mount policy; `*` is the fallback for a path no key mentions. */
                                                            

// Every editable field is volatile: the Host builds a plugin's settings page from
// its volatile fields only — a config with none is left out of
// `settings.describe()` entirely, so the browser half would never see the
// namespace — and it refuses writes below a non-volatile node.

                         
                                                                                 
                                             
                                                                                      
                                                                          
                                                                              
                                 
                                                   
                                  
 

export const Config = Schema.object({
  apptainerPath: Schema.string().volatile(),
  // A dictionary of the three mount decisions, plus the `null` a bare YAML key
  // produces, which `mergePermissions` reads as "ro". Constraining the values
  // here makes the Host reject a bad one at write time instead of failing plugin
  // load — and taking the tool with it — on the next restart.
  permissions: Schema.dict(Schema.union([
    Schema.const(false), Schema.const(null), Schema.const('ro'), Schema.const(true),
  ])).volatile(),
  allowImages: Schema.array(Schema.string()).default([]).volatile(),
  allowFakeroot: Schema.boolean().default(false).volatile(),
})

export const name = 'dsh-apptainer-runner'

/** Cordis services this plugin needs; it stays unloaded until they are available. */
export const inject = ['tools', 'sandboxPolicy', 'subprocess']

/** Container path the session workspace is always mounted read-write at. */
const WORKSPACE_MOUNT = '/work'

/** Defaults, merged under `config.permissions` so a deployment states differences. */
const DEFAULT_PERMISSIONS                  = { '*': false, '/home': false, '/tmp': true }

/** Same in-memory tail and full-stream spill budget as the bash executor. */
const OUTPUT_TAIL_BYTES = 64_000
const OUTPUT_SPILL_BYTES = 64 * 1024 * 1024

/** SIGTERM-to-SIGKILL grace for the managed process range. */
const TERMINATION_GRACE_MS = 3_000

/**
 * Wait slice for a foreground job without a deadline. Each slice is a live
 * registry waiter, so the job's settlement stays awaited (no completion notice)
 * and the record becomes removable when it finally settles.
 */
const WAIT_SLICE_MS = 60_000

/** One extra mount requested by the model. */
                    
                
                 
 

/** The model-facing arguments, inferred by `defineTool` from `parameters`. */
                   
               
                 
                  
                    
                                                                                 
                                                                                
                               
                    
                    
                             
 

/** The message of a thrown value, for a spawn or provider failure note. */
function messageOf(error         )         {
  return error instanceof Error ? error.message : String(error)
}

/** Resolve the Apptainer binary, honouring the configured override. */
function resolveApptainer(configured                    )                     {
  if (configured !== undefined) return existsSync(configured) ? configured : undefined
  const found = spawnSync('sh', ['-c', 'command -v apptainer || command -v singularity'], { encoding: 'utf8' })
  const path = found.stdout?.trim()
  return path !== undefined && path.length > 0 ? path : undefined
}

/**
 * Merge the deployment's table over the defaults and validate every value.
 * @param configured - the raw `permissions` config value, if any.
 * @returns the effective, validated table.
 */
export function mergePermissions(configured                                                               )                  {
  const merged                  = { ...DEFAULT_PERMISSIONS }
  for (const [key, raw] of Object.entries(configured ?? {})) {
    if (key !== '*') {
      if (!key.startsWith('/')) throw new Error(`permissions key must be an absolute host path or "*", got ${JSON.stringify(key)}`)
    }
    // A bare key (`/data:`) parses as YAML null, not `undefined`, and means
    // read-only — the one shorthand this table has.
    merged[key] = raw == null ? 'ro' : raw
  }
  for (const [key, value] of Object.entries(merged)) {
    if (value !== false && value !== true && value !== 'ro') {
      throw new Error(`permissions["${key}"] must be false, true or "ro", got ${JSON.stringify(value)}`)
    }
  }
  return merged
}

/**
 * Resolve the permission for one host path: the longest matching key wins, with
 * `*` as the fallback.
 * @param table - a validated permission table.
 * @param path - the absolute host path a bind names.
 * @returns the effective permission.
 */
export function resolvePathPermission(table                 , path        )                 {
  let best                            
  let bestLength = -1
  for (const [key, value] of Object.entries(table)) {
    if (key === '*' || key === '/home' || key === '/tmp') continue
    if ((path === key || path.startsWith(key.endsWith('/') ? key : `${key}/`)) && key.length > bestLength) {
      best = value
      bestLength = key.length
    }
  }
  return best ?? table['*'] ?? false
}

/**
 * Build the complete Apptainer argv.
 *
 * Every boundary rule lives here so the spawned command is auditable in one place.
 * @param options - binary, image, workspace root, permissions and model arguments.
 * @returns the argv to spawn.
 */
export function buildArgv(options   
                   
               
                       
                              
               
 )           {
  const { apptainer, image, workspaceRoot, permissions, args } = options
  const argv = [apptainer, 'exec', '--containall', '--no-home', '--writable-tmpfs']
  // `/home` and `/tmp` select Apptainer's own isolation flags rather than binds.
  if (permissions['/home'] === true) argv.splice(argv.indexOf('--no-home'), 1)
  if (permissions['/tmp'] !== true) argv.push('--no-mount', 'tmp')
  // The one standing read-write grant, at a neutral path so the host workspace path
  // never materializes inside the container.
  argv.push('--bind', `${workspaceRoot}:${WORKSPACE_MOUNT}:rw`)
  for (const bind of args.binds ?? []) {
    const target = bind.target ?? bind.source
    if (!isAbsolute(bind.source)) throw new Error(`bind source must be an absolute path: ${JSON.stringify(bind.source)}`)
    if (!existsSync(bind.source)) throw new Error(`bind source does not exist on the host: ${JSON.stringify(bind.source)}`)
    if (!isAbsolute(target)) throw new Error(`bind target must be an absolute path: ${JSON.stringify(target)}`)
    const permission = bind.source === workspaceRoot ? true : resolvePathPermission(permissions, bind.source)
    if (permission === false) continue
    argv.push('--bind', `${bind.source}:${target}:${permission === true ? 'rw' : 'ro'}`)
  }
  for (const [key, value] of Object.entries(args.env ?? {})) argv.push('--env', `${key}=${String(value)}`)
  if (args.fakeroot === true) argv.push('--fakeroot')
  argv.push('--pwd', args.workdir ?? WORKSPACE_MOUNT, image, '/bin/sh', '-c', args.command)
  return argv
}

/** One run, as `execute` reports it. */
/** A registered background apptainer process, addressed through the generic job tools. */
                            
                    
               
 

/** A foreground call whose wait expired while its process kept running as a job. */
                          
                  
               
                   
                
 

                     
                         
                               
                
                
                   
                   
                  
                   
                    
                          
                          
                          
                          
 

/** The effective bind policy reported by `apptainer_binds`. */
                                  
                          
                                                          
                                                        
                                                  
 

/** JSON schema for one permission value: `false`, `true` or `'ro'`. */
const accessSchema = {
  oneOf: [{ type: 'boolean'          }, { type: 'string'         , const: 'ro' }],
}         

export function apply(ctx         , config        ) {
  // The mount policy is read once per call, like every other volatile field, so a
  // save on the settings page governs the next run without reloading the plugin.
  // Merging here keeps the deployment defaults under whatever the user overrode.
  const permissionsNow = () => mergePermissions(config.permissions.get())

  /** The all-empty foreground result used by spawn and provider failures. */
  const emptyResult = (timeoutMs        , timedOut         , exec               , workspaceRoot        )            => ({
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    workspace: workspaceRoot,
    timedOut,
    aborted: exec.signal?.aborted === true && !timedOut,
    timeoutMs,
    truncated: false,
    stdoutTruncated: false,
    stderrTruncated: false,
  })

  /**
   * Read one settled process into the canonical foreground result.
   * @param handle - the settled subprocess.
   * @param timeoutMs - the per-call timeout (also for a job-backed foreground call).
   * @param timedOut - whether the deadline killed the run; evaluated after settlement.
   * @param exec - the calling tool execution.
   * @param workspaceRoot - the mounted workspace root.
   * @returns the foreground result.
   */
  const settleResult = async (
    handle                  ,
    timeoutMs        ,
    timedOut                           ,
    exec               ,
    workspaceRoot        ,
  )                     => {
    let outcome
    try {
      outcome = await handle.done
    } catch (error) {
      const killed = typeof timedOut === 'function' ? timedOut() : timedOut
      const run = emptyResult(timeoutMs, killed, exec, workspaceRoot)
      run.stderr = `apptainer_run: ${messageOf(error)}`
      return run
    }
    const killed = typeof timedOut === 'function' ? timedOut() : timedOut
    const stdout = handle.collected.stdout?.readFrom(0)
    const stderr = handle.collected.stderr?.readFrom(0)
    // A non-zero exit is a normal outcome, not a failure: report the canonical
    // value and let `output.render` explain it.
    return {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stdout: stdout?.text ?? '',
      stderr: stderr?.text ?? '',
      workspace: workspaceRoot,
      timedOut: killed,
      aborted: exec.signal?.aborted === true && !killed,
      timeoutMs,
      truncated: (stdout?.lossy ?? false) || (stderr?.lossy ?? false),
      stdoutTruncated: stdout?.lossy ?? false,
      stderrTruncated: stderr?.lossy ?? false,
      ...(stdout?.spillPath === undefined ? {} : { stdoutSpillPath: stdout.spillPath }),
      ...(stderr?.spillPath === undefined ? {} : { stderrSpillPath: stderr.spillPath }),
    }
  }

  /** Render job-ring chunks the same way a later job_output read would. */
  const renderChunks = (chunks                     )         => {
    const out = chunks.filter(chunk => chunk.channel !== 'stderr').map(chunk => chunk.text).join('')
    const err = chunks.filter(chunk => chunk.channel === 'stderr').map(chunk => chunk.text).join('')
    const separator = out.length > 0 && !out.endsWith('\n') ? '\n' : ''
    return out + (err.length > 0 ? `${separator}[stderr]\n${err}` : '')
  }

  /**
   * Spawn the apptainer process inside a job starter and return its handle.
   * @param jobs - the composed registry.
   * @param args - model arguments for the label.
   * @param exec - the tool call carrying the owner and call ids.
   * @param argv - the apptainer argv.
   * @param cwd - the host working directory.
   * @returns the job id and its live process.
   */
  const startJob = (
    jobs             ,
    args         ,
    exec               ,
    argv                   ,
    cwd        ,
  )                                          => {
    let handle                              
    let cancelled = false
    const source = (channel                     )                  => ({
      channel,
      read: (fromByte) => {
        const reader = handle?.collected[channel]
        return reader === undefined
          ? { text: '', nextOffset: fromByte, lossy: false }
          : reader.readFrom(fromByte)
      },
    })
    const id = jobs.start({
      kind: 'apptainer',
      label: `${args.image}: ${args.command}`,
      ...(exec.agent === undefined ? {} : { owner: exec.agent.id }),
      toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
      output: [source('stdout'), source('stderr')],
      run: () => {
        handle = ctx.subprocess.spawn({
          argv,
          cwd,
          stdio: {
            stdin: 'ignore',
            stdout: { maxBytes: OUTPUT_TAIL_BYTES, spill: { maxBytes: OUTPUT_SPILL_BYTES } },
            stderr: { maxBytes: OUTPUT_TAIL_BYTES, spill: { maxBytes: OUTPUT_SPILL_BYTES } },
          },
          graceMs: TERMINATION_GRACE_MS,
        })
        const running = handle
        return {
          cancel: () => {
            cancelled = true
            running.terminate()
          },
          done: running.done.then((outcome) => ({
            status: cancelled || outcome.signal !== null ? 'killed' : 'completed',
            detail: cancelled
              ? 'cancelled'
              : outcome.signal !== null ? `signal: ${outcome.signal}` : `exit code: ${outcome.exitCode ?? 0}`,
            ...(outcome.exitCode === null ? {} : { exitCode: outcome.exitCode }),
          })).catch((error) => ({ status: 'failed'         , detail: messageOf(error) })),
        }
      },
    })
    if (handle === undefined) throw new Error('apptainer_run: the job starter did not publish a process')
    return { id, handle }
  }

  /** Register a background apptainer process and return its id. */
  const startBackground = (
    jobs             ,
    args         ,
    exec               ,
    argv                   ,
    cwd        ,
  )                   => {
    const { id } = startJob(jobs, args, exec, argv, cwd)
    return { kind: 'background', jobId: id }
  }

  /**
   * Run a foreground call through the job registry: wait up to the per-call
   * timeout, keeping the still-running process as a background job instead of
   * killing it when the wait expires.
   * @param jobs - the composed registry.
   * @param args - model arguments.
   * @param exec - the tool call.
   * @param argv - the apptainer argv.
   * @param cwd - the host working directory.
   * @param timeoutMs - the wait limit; 0 waits until the process settles.
   * @returns the foreground result or the promoted job reference.
   */
  const runAsJob = async (
    jobs             ,
    args         ,
    exec               ,
    argv                   ,
    cwd        ,
    timeoutMs        ,
    workspaceRoot        ,
  )                                      => {
    const { id, handle } = startJob(jobs, args, exec, argv, cwd)
    const owner = exec.agent?.id
    /** Stop a job this call started and remove a settled record the model never saw. */
    const stop = async (reason        )                => {
      jobs.kill(id, owner, reason)
      try {
        await jobs.wait(id, WAIT_SLICE_MS, owner)
      } catch {
        // The registry may be unavailable; the process handle still guarantees
        // the spawn this call owns is gone.
        await handle.done.catch(() => {})
      }
      try {
        jobs.remove(id, owner)
      } catch {
        // The registry may still be settling the kill; the record remains for
        // its own teardown rather than being forced away mid-settlement.
      }
    }
    if (timeoutMs === 0) {
      // Wait through the registry in slices, not on the raw process: a
      // foreground call must not surface the internal job's completion notice
      // or leave its record behind after the process settles.
      while (true) {
        let view
        try {
          view = await jobs.wait(id, WAIT_SLICE_MS, owner, exec.signal)
        } catch (error) {
          await stop('tool call aborted')
          throw error
        }
        if (view.status !== 'running' && view.status !== 'stopping') break
      }
      try {
        jobs.remove(id, owner)
      } catch {
        // A settled job is removable; a racing settlement may already own it.
      }
      return settleResult(handle, timeoutMs, false, exec, workspaceRoot)
    }
    let view
    try {
      view = await jobs.wait(id, timeoutMs, owner, exec.signal)
    } catch (error) {
      await stop('tool call aborted')
      throw error
    }
    if (view.status === 'running' || view.status === 'stopping') {
      const read = jobs.read(id, owner)
      return { kind: 'promoted', jobId: id, timeoutMs, output: renderChunks(read.chunks) }
    }
    try {
      jobs.remove(id, owner)
    } catch {
      // See above: another teardown may already own this settled record.
    }
    return settleResult(handle, timeoutMs, false, exec, workspaceRoot)
  }

  /**
   * Build one tool variant. The job-aware variant advertises
   * `run_in_background`, promotes a timed-out foreground call into a job, and
   * returns job ids; the foreground-only variant keeps the existing timeout
   * kill without a registry.
   * @param jobs - the composed job registry, if any.
   */
  const tool = (jobs                         ) => {
    const foregroundProperties = {
      // A killed child reports `null` or the exit code apptainer translated
      // the termination signal into; a spawn error leaves it null. The
      // pipeline rejects any value its own `output.schema` refuses — which
      // would replace the report explaining the timeout with an opaque
      // "invalid output".
      exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
      signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      stdout: { type: 'string' },
      stderr: { type: 'string' },
      workspace: { type: 'string' },
      timedOut: { type: 'boolean' },
      aborted: { type: 'boolean' },
      timeoutMs: { type: 'number' },
      truncated: { type: 'boolean' },
      stdoutTruncated: { type: 'boolean' },
      stderrTruncated: { type: 'boolean' },
      stdoutSpillPath: { type: 'string' },
      stderrSpillPath: { type: 'string' },
    }         
    return defineTool({
      name: 'apptainer_run',
      description: [
        'Run a command inside an Apptainer/Singularity image with a workspace-write-equivalent boundary.',
        `The session workspace is mounted read-write at ${WORKSPACE_MOUNT}, which is also the default working directory.`,
        'Every other host path must be requested through binds; the deployment permission table decides whether a source mounts at all, and mounts it read-only unless the table grants write access.',
        'The container never sees the host home directory, /tmp or /etc, and writes outside the bound paths stay in a throwaway overlay.',
        'Use it for containerized builds and tests that the file sandbox cannot run.',
        'Call apptainer_binds to list the deployment\'s allowed bind sources and their access.',
        'Large stdout/stderr keeps a bounded tail and spills the complete stream to a file named in the result; redirect inside the command when you want a different budget.',
      ].join(' '),
      parameters: {
        image: { type: 'string', required: true, description: 'Absolute path to a container image on the host.' },
        command: { type: 'string', required: true, description: 'Shell command to run inside the container.' },
        workdir: { type: 'string', description: `Absolute working directory inside the container. Defaults to ${WORKSPACE_MOUNT}.` },
        timeoutMs: {
          type: 'number',
          description: jobs === undefined
            ? 'Timeout in milliseconds. Omit or set 0 to run without a wall-clock limit.'
            : 'Timeout in milliseconds. On expiry the run moves to a background job instead of being killed; omit or set 0 to wait without a limit.',
        },
        binds: {
          type: 'array',
          description: 'Extra host paths to mount. Whether a source mounts, and whether it is writable, comes from the deployment permission table; call apptainer_binds to list the allowed sources.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              source: { type: 'string', required: true, description: 'Absolute host path to mount.' },
              target: { type: 'string', description: 'Absolute container path. Defaults to the source path.' },
            },
          },
        },
        env: { type: 'object', additionalProperties: true, description: 'Environment variables to set inside the container, as a string map.' },
        fakeroot: { type: 'boolean', description: 'Run as fake root inside the container. Only when the deployment enables it.' },
        ...jobs === undefined ? {} : {
          run_in_background: {
            type: 'boolean'         ,
            description: 'Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies.',
          },
        },
      },
      output: {
        schema: jobs === undefined
          ? { type: 'object'         , additionalProperties: false, properties: foregroundProperties }
          : {
              oneOf: [
                { type: 'object'         , additionalProperties: false, properties: foregroundProperties },
                {
                  type: 'object'         ,
                  additionalProperties: false,
                  properties: {
                    kind: { type: 'string'         , const: 'background' },
                    jobId: { type: 'string'          },
                  },
                },
                {
                  type: 'object'         ,
                  additionalProperties: false,
                  properties: {
                    kind: { type: 'string'         , const: 'promoted' },
                    jobId: { type: 'string'          },
                    timeoutMs: { type: 'number'          },
                    output: { type: 'string'          },
                  },
                },
              ],
            },
        render: (_args, value) => {
          const background = value                             
          if (background.kind === 'background') {
            return [{ type: 'text', text: `started background job ${String(background.jobId)}` }]
          }
          const promoted = value                           
          if (promoted.kind === 'promoted') {
            const body = promoted.output !== undefined && promoted.output.length > 0
              ? promoted.output.endsWith('\n') ? promoted.output : `${promoted.output}\n`
              : ''
            return [{ type: 'text', text: `${body}[still running after ${String(promoted.timeoutMs)}ms; moved to background job ${String(promoted.jobId)}]` }]
          }
          const run = value             
          const stream = (text        , truncated         , spillPath                    )         => {
            if (!truncated) return text
            const separator = text.length > 0 && !text.endsWith('\n') ? '\n' : ''
            return `${text}${separator}[output truncated; full output: ${spillPath ?? '(unavailable)'}]`
          }
          const lines           = []
          const stdout = stream(run.stdout, run.stdoutTruncated, run.stdoutSpillPath)
          const stderr = stream(run.stderr, run.stderrTruncated, run.stderrSpillPath)
          if (stdout.length > 0) lines.push(`--- stdout ---\n${stdout}`)
          if (stderr.length > 0) lines.push(`--- stderr ---\n${stderr}`)
          if (lines.length === 0) lines.push('(no output)')
          if (run.timedOut) lines.push(`[timed out after ${run.timeoutMs}ms]`)
          if (run.signal !== null) lines.push(`[killed by signal: ${run.signal}]`)
          lines.push(`exit code: ${String(run.exitCode)}`)
          lines.push(`workspace (mounted read-write): ${run.workspace}`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args         , exec) {
        const agent = exec.agent
        if (agent === undefined) throw new Error('apptainer_run requires an agent session to resolve the workspace')
        const cwd = agent.session.header.cwd
        if (cwd === undefined) throw new Error('apptainer_run requires a session with a working directory')
        const workspaceRoot = resolve(ctx.sandboxPolicy.resolve({ session: agent.session }).workspaceRoot)

        // Read every volatile field once, at the start of the operation, so one run
        // sees a single consistent configuration even if the settings page saves
        // while it is in flight.
        const apptainer = resolveApptainer(config.apptainerPath.get())
        if (apptainer === undefined) throw new Error('apptainer_run found no `apptainer` or `singularity` binary on PATH')
        if (!isAbsolute(args.image)) throw new Error(`image must be an absolute path: ${JSON.stringify(args.image)}`)
        if (!existsSync(args.image)) throw new Error(`image does not exist on the host: ${JSON.stringify(args.image)}`)
        const allowImages = config.allowImages.get()
        if (allowImages.length > 0 && !allowImages.includes(args.image)) {
          throw new Error(`image is not in this deployment's allowImages: ${JSON.stringify(args.image)}`)
        }
        const permissions = permissionsNow()
        if (args.fakeroot === true && config.allowFakeroot.get() !== true) {
          throw new Error('apptainer_run: fakeroot is disabled by this deployment; ask the operator to enable allowFakeroot')
        }
        for (const bind of args.binds ?? []) {
          if (!isAbsolute(bind.source) || !existsSync(bind.source)) {
            throw new Error(`bind source must be an existing absolute path: ${JSON.stringify(bind.source)}`)
          }
          if (resolvePathPermission(permissions, bind.source) === false) {
            throw new Error(`bind source is not permitted by this deployment's permission table: ${JSON.stringify(bind.source)}; call apptainer_binds to list the allowed sources`)
          }
        }

        exec.signal?.throwIfAborted()

        const argv = buildArgv({ apptainer, image: args.image, workspaceRoot, permissions, args })
        if (args.run_in_background === true) {
          if (jobs === undefined) throw new Error('apptainer_run background jobs are not composed in this deployment')
          return startBackground(jobs, args, exec, argv, cwd)
        }

        const timeoutMs = args.timeoutMs ?? 0
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
          throw new Error(`timeoutMs must be a non-negative finite number of milliseconds, got ${JSON.stringify(args.timeoutMs)}`)
        }
        if (jobs !== undefined) return runAsJob(jobs, args, exec, argv, cwd, timeoutMs, workspaceRoot)

        // Without a registry, the per-call timeout is a kill deadline.
        const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
        const signal = timeout === undefined
          ? exec.signal
          : exec.signal === undefined ? timeout : AbortSignal.any([timeout, exec.signal])
        let handle                  
        try {
          handle = ctx.subprocess.spawn({
            argv,
            cwd,
            stdio: {
              stdin: 'ignore',
              stdout: { maxBytes: OUTPUT_TAIL_BYTES, spill: { maxBytes: OUTPUT_SPILL_BYTES } },
              stderr: { maxBytes: OUTPUT_TAIL_BYTES, spill: { maxBytes: OUTPUT_SPILL_BYTES } },
            },
            graceMs: TERMINATION_GRACE_MS,
            ...(signal === undefined ? {} : { signal }),
          })
        } catch (error) {
          const run = emptyResult(timeoutMs, timeout?.aborted === true, exec, workspaceRoot)
          run.stderr = `apptainer_run: ${messageOf(error)}`
          return run
        }
        return settleResult(handle, timeoutMs, () => timeout?.aborted === true, exec, workspaceRoot)
      },
    })
  }

  /** The effective permission table as the model-facing listing. */
  const bindsTool = defineTool({
    name: 'apptainer_binds',
    description: [
      'List the effective host-path permission table for apptainer_run.',
      'It reports the `*` fallback, the `/home` and `/tmp` isolation flags, and every explicit path with its access; pass an absolute path to resolve one source through the longest matching key.',
      'Call it before choosing binds: a source mounts only when the table grants it, and only the table decides read-only versus read-write.',
    ].join(' '),
    parameters: {
      path: { type: 'string', description: 'Optional absolute host path to resolve through the permission table.' },
    },
    output: {
      schema: {
        type: 'object'         ,
        additionalProperties: false,
        properties: {
          fallback: accessSchema,
          isolation: {
            type: 'object'         ,
            additionalProperties: false,
            properties: { home: accessSchema, tmp: accessSchema },
          },
          paths: {
            type: 'array'         ,
            items: {
              type: 'object'         ,
              additionalProperties: false,
              properties: { path: { type: 'string'          }, access: accessSchema },
            },
          },
          query: {
            type: 'object'         ,
            additionalProperties: false,
            properties: { path: { type: 'string'          }, access: accessSchema },
          },
        },
      },
      render: (_args, value) => {
        const result = value                   
        const accessText = (access                )         => access === true
          ? 'read-write'
          : access === 'ro' ? 'read-only' : 'not mounted'
        const lines = ['Bind sources (longest matching path wins):']
        if (result.paths.length === 0) lines.push('- (none)')
        for (const entry of result.paths) lines.push(`- ${entry.path}: ${accessText(entry.access)}`)
        lines.push(`Other paths: ${accessText(result.fallback)}`)
        lines.push(`/home: ${accessText(result.isolation.home)} (isolation flag)`)
        lines.push(`/tmp: ${accessText(result.isolation.tmp)} (isolation flag)`)
        if (result.query !== undefined) lines.push(`Query ${result.query.path}: ${accessText(result.query.access)}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const path = args.path
      if (path !== undefined && !isAbsolute(path)) {
        throw new Error('apptainer_binds: path must be an absolute host path')
      }
      const table = permissionsNow()
      const paths = Object.entries(table)
        .filter(([key]) => key !== '*' && key !== '/home' && key !== '/tmp')
        .map(([source, access]) => ({ path: source, access }))
      return {
        fallback: table['*'] ?? false,
        isolation: { home: table['/home'] ?? false, tmp: table['/tmp'] ?? true },
        paths,
        ...path === undefined ? {} : { query: { path, access: resolvePathPermission(table, path) } },
      }
    },
  })
  ctx.tools.register(bindsTool)

  // The background surface follows the registry, like the bash tool: register the
  // foreground-only variant now unless a registry is already composed, and
  // replace it while `ctx.jobs` is present.
  let foregroundOnly = ctx.get('jobs') === undefined ? ctx.tools.register(tool(undefined)) : undefined
  ctx.inject(['jobs'], (jobCtx) => {
    foregroundOnly?.()
    foregroundOnly = undefined
    const unregister = ctx.tools.register(tool(jobCtx.jobs))
    jobCtx.effect(() => unregister)
  })
}
