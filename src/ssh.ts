// GPU readings and specs over SSH, for a paired machine whose Orca cannot run Fleet Monitor: Orca's
// headless server loads no plugins, and what Orca itself says of a machine has no GPU in it.
//
// Off unless the person names a machine and an SSH alias in settings (`SSH for headless machines`).
// Then, while a panel is open, this computer runs its own `ssh` with that alias and one fixed command
// (`sshCommand`), which only reads: nvidia-smi, amd-smi and a few files under /proc, /sys and /etc.
// Nothing is installed there, and each tool has a time limit. Nothing from the other machine ever
// reaches a command line, and what it answers is bounded and parsed like a beacon's.
//
// `ssh` is never left to ask a question (BatchMode), and connects only to a host whose key is
// already known (StrictHostKeyChecking), so a machine must have been connected to once by hand. A
// jump host the person's config sends it through is OpenSSH's own second connection, which goes by
// that config alone.
import { existsSync } from 'node:fs'
import path from 'node:path'
import { AMD_METRIC_FLAGS, AMD_SMI_MAX_BYTES, AMD_STATIC_FLAGS, parseAmdMetric, parseAmdStatic, STATIC_MS, type AmdStatic } from './amd-smi.ts'
import { clipText, COUNT_LIMITS, TEXT_LIMITS } from './bounds.ts'
import { createProcessRunner, isRunnable, type CommandResult } from './cli.ts'
import { NVIDIA_SMI_ARGS, NVIDIA_SMI_BASIC_ARGS, parseNvidiaDevices } from './gpu-devices.ts'
import type { MachineSpecs, SshReading } from './model.ts'
import { countCores, machineSpecs, modelName, parseMaxFreq, parseOsRelease } from './specs.ts'
import { t } from '../panel/i18n.mjs'

export const SSH_INTERVAL_MS = 15_000
/** The first wait after a failure, doubling up to SSH_RETRY_MAX_MS. */
export const SSH_RETRY_MS = 60_000
/** Also the wait after a refused key: more tries at once would fail alike, and a server that counts
 *  failed logins could shut this computer out. */
export const SSH_RETRY_MAX_MS = 10 * 60_000
/** Connecting (8 s), then three tools at TOOL_SECONDS each at worst. */
export const SSH_TIMEOUT_MS = 30_000
const TOOL_SECONDS = 6
/** Full reads in a row that may lack an AMD GPU's name before it waits for the next regular one. */
const NAME_TRIES = 3
/** Machines read at once. */
const MAX_RUNNING = 2

// --- the setting -----------------------------------------------------------------------------

/** What may be given to `ssh` as a destination: an alias from ~/.ssh/config, a host name or
 *  address, or user@host. Never anything that could read as an option. */
export function isSshAlias(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value)
}

/**
 * The setting's text, `machine = alias` with commas, semicolons or new lines between, as aliases by
 * machine (its name in Orca, lower case, or its id). An alias alone stands for the machine of that
 * name, `user@host` for the one named `host`. `invalid` has
 * the entries that name no machine or an alias ssh may not be given.
 */
export function parseSshHosts(text: unknown): { hosts: Map<string, string>; invalid: string[] } {
  const hosts = new Map<string, string>()
  const invalid: string[] = []
  for (const part of typeof text === 'string' ? text.split(/[,;\n]/) : []) {
    const entry = part.trim()
    if (!entry || hosts.size >= COUNT_LIMITS.environments) continue
    // An alias holds no `=`, a machine's name may.
    const at = entry.lastIndexOf('=')
    const machine = (at === -1 ? entry.slice(entry.lastIndexOf('@') + 1) : entry.slice(0, at)).trim().toLowerCase()
    const alias = at === -1 ? entry : entry.slice(at + 1).trim()
    if (machine && isSshAlias(alias)) hosts.set(machine, alias)
    else invalid.push(clipText(entry, TEXT_LIMITS.label))
  }
  return { hosts, invalid }
}

// --- the command -----------------------------------------------------------------------------

const MARK = 'FLEETMON-SSH-1'
const query = (args: readonly string[]): string => `"$n" ${args.join(' ')}`
const PCI = '/sys/bus/pci/drivers'
/** Whether a driver has a GPU the kernel has put to sleep: its tool would wake it. */
const asleep = (driver: string): string => `cat ${PCI}/${driver}/*:*/power/runtime_status | grep -q "^suspend"`

/** Runs `body` with the maker's tool as `$n`, where its driver runs a GPU and none is asleep. The
 *  section `@<driver>-gpu` says there is one, so a machine whose tool gives nothing can be told. */
const withTool = (driver: string, places: readonly string[], body: string): string =>
  `if ls -d ${PCI}/${driver}/*:* >/dev/null && ${asleep(driver)}; then :; else if ls -d ${PCI}/${driver}/*:* >/dev/null; then echo; echo "@${driver}-gpu"; fi; for n in ${places.join(' ')}; do if command -v "$n" >/dev/null; then ${body}; break; fi; done; fi`

/** Without a driver on the PCI bus (WSL) `nvidia-smi` is still asked. A second run only when the
 *  first was refused for its arguments (exit code 2), never after one that hung. */
const NVIDIA_SCRIPT = withTool('nvidia', ['nvidia-smi', '/usr/bin/nvidia-smi', '/usr/lib/wsl/lib/nvidia-smi'], `echo; echo "@nvidia"; $T ${query(NVIDIA_SMI_ARGS)}; if [ $? = 2 ]; then $T ${query(NVIDIA_SMI_BASIC_ARGS)}; fi`)

const amdScript = (full: boolean): string => {
  // Refused flags: again without any, in a section of its own, which replaces the first. Not after
  // a run that took too long (124, 143 from BusyBox, or 137 when it had to be killed).
  const ask = (command: string, flags: readonly string[]): string =>
    `echo; echo "@amd-${command}"; $T "$n" ${command} ${flags.join(' ')} --json; case $? in 0|124|137|143) ;; *) echo; echo "@amd-${command}"; $T "$n" ${command} --json;; esac`
  return `if ls -d ${PCI}/amdgpu/*:* >/dev/null; then ${withTool('amdgpu', ['amd-smi', '/opt/rocm/bin/amd-smi', '/usr/bin/amd-smi'], `${ask('metric', AMD_METRIC_FLAGS)}${full ? `; ${ask('static', AMD_STATIC_FLAGS)}` : ''}`)}; fi`
}
const SPECS_SCRIPT = [
  'echo; echo "@uname"; uname -s; uname -r; uname -m',
  'echo; echo "@os"; cat /etc/os-release || cat /usr/lib/os-release',
  'echo; echo "@vendor"; cat /sys/class/dmi/id/sys_vendor',
  'echo; echo "@product"; cat /sys/class/dmi/id/product_name || tr -d "\\000" </proc/device-tree/model',
  'echo; echo "@cpu"; grep -m 1 "^model name" /proc/cpuinfo',
  'echo; echo "@cores"; cat /sys/devices/system/cpu/cpu[0-9]*/topology/thread_siblings_list | sort -u',
  'echo; echo "@freq"; cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq'
]

/** The one command run there, in `sh` whatever the login shell is (so no single quote may be in
 *  it): the GPUs, and with `full` also what the machine is, which is asked less often. */
export function sshCommand(full: boolean): string {
  const script = [
    'exec 2>/dev/null',
    'export LC_ALL=C',
    `echo; echo ${MARK}`,
    `T=; command -v timeout >/dev/null && T="timeout ${TOOL_SECONDS}"`,
    ...(full ? SPECS_SCRIPT : []),
    NVIDIA_SCRIPT,
    amdScript(full),
    'echo; echo "@end"'
  ].join('; ')
  return `exec /bin/sh -c '${script}'`
}

/** ssh's own arguments. What a person's config sets for the alias (user, port, key, jump host)
 *  still counts, except what would ask, forward, or run something else. */
export function sshArgs(alias: string, full: boolean): string[] {
  const options = [
    'BatchMode=yes',
    'StrictHostKeyChecking=yes',
    'ConnectTimeout=8',
    'ConnectionAttempts=1',
    'ServerAliveInterval=5',
    'ServerAliveCountMax=2',
    'ClearAllForwardings=yes',
    'ForwardAgent=no',
    'ForwardX11=no',
    'PermitLocalCommand=no',
    'RemoteCommand=none',
    // A shared connection that is already open is used; one is never left open for this.
    'ControlMaster=no',
    'LogLevel=ERROR'
  ]
  return ['-T', ...options.flatMap((option) => ['-o', option]), '--', alias, sshCommand(full)]
}

// --- the answer ------------------------------------------------------------------------------

/** Node's name for what `uname -m` says. */
const ARCH: Record<string, string> = { x86_64: 'x64', amd64: 'x64', aarch64: 'arm64', i686: 'ia32' }

export type SshAnswer = Omit<SshReading, 'at'> & {
  /** `amd-smi static`'s part, kept between the answers that have it. */
  amdStatic: Map<number, AmdStatic>
  /** An AMD GPU was read whose name and power limit are not known yet. */
  amdUnnamed: boolean
  /** A tool gave no reading of an awake GPU its driver runs. */
  unread: 'nvidia' | 'amd' | null
}

/** The command's output, or null when it is not that (another shell, a machine that is not Unix). */
export function parseSshAnswer(text: unknown, known: ReadonlyMap<number, AmdStatic> = new Map()): SshAnswer | null {
  if (typeof text !== 'string') return null
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''))
  // A login script may print something first.
  const start = lines.indexOf(MARK)
  if (start === -1 || !lines.includes('@end', start)) return null
  const parts = new Map<string, string[]>()
  let part: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^@[a-z-]+$/.test(line)) parts.set(line.slice(1), (part = []))
    else part.push(line)
  }
  const body = (name: string): string => (parts.get(name) ?? []).join('\n')
  const [kernel, release, machine] = (parts.get('uname') ?? []).map((line) => clipText(line.trim(), TEXT_LIMITS.label))
  const arch = machine ? (Object.hasOwn(ARCH, machine) ? ARCH[machine]! : machine) : null
  const cpu = /^model name\s*:\s*(.+)$/m.exec(body('cpu'))?.[1]?.trim()
  const nvidia = parseNvidiaDevices(body('nvidia'))
  const fresh = parseAmdStatic(body('amd-static'))
  const amdStatic = fresh.size > 0 ? fresh : new Map(known)
  const amd = parseAmdMetric(body('amd-metric'), amdStatic)
  return {
    specs: machineSpecs({
      os: parseOsRelease(body('os')),
      model: modelName(body('vendor'), body('product')),
      physicalCores: countCores(parts.get('cores') ?? []),
      maxMHz: parseMaxFreq(body('freq').trim())
    }),
    host: {
      platform: kernel === 'Linux' ? 'linux' : kernel === 'Darwin' ? 'darwin' : null,
      arch,
      release: release || null,
      cpuModel: cpu ? clipText(cpu, TEXT_LIMITS.name) : null
    },
    devices: [...nvidia, ...amd].slice(0, COUNT_LIMITS.gpus),
    amdStatic,
    amdUnnamed: amd.length > 0 && amdStatic.size === 0,
    unread: parts.has('nvidia-gpu') && nvidia.length === 0 ? 'nvidia' : parts.has('amdgpu-gpu') && amd.length === 0 ? 'amd' : null
  }
}

/** Why a run gave nothing, in one line: ssh's own last word where it had one. */
function failureOf(result: CommandResult): string {
  if (result.spawnError) return clipText(result.spawnError, 200)
  if (result.timedOut) return t('cli.timedOut', { command: 'ssh' })
  const last = result.stderr
    .split('\n')
    .map((line) => line.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim())
    .filter(Boolean)
    .pop()
  return last ? clipText(last, 200) : t('cli.sshAnswer')
}

/** A failure that trying again soon will not mend: a refused key, or a host never connected to. */
const needsPerson = (result: CommandResult): boolean => /permission denied|host key|too many authentication/i.test(result.stderr)

// --- when it runs ----------------------------------------------------------------------------

export type SshRunner = { run: (alias: string, full: boolean) => Promise<CommandResult>; stop(): void }
/** A paired machine as the schedule sees it; `wanted` while only SSH can give its GPUs. */
export type SshTarget = { id: string; name: string; wanted: boolean }

type Slot = {
  alias: string
  due: number
  failures: number
  running: boolean
  problem: string | null
  answer: SshAnswer | null
  /** When the last good answer came, and the last one with what the machine is. */
  at: number
  fullAt: number
  /** Full reads in a row that gave an AMD GPU no name. */
  unnamed: number
}

/** Reads the machines the person linked to an SSH alias, one call at a time each. */
export class SshReader {
  private readonly runner: SshRunner
  private readonly now: () => number
  private readonly onChange: (id: string) => void
  private hosts: ReadonlyMap<string, string> = new Map()
  private readonly slots = new Map<string, Slot>()
  private stopped = false

  constructor(deps: { runner: SshRunner; now: () => number; onChange: (id: string) => void }) {
    this.runner = deps.runner
    this.now = deps.now
    this.onChange = deps.onChange
  }

  /** Aliases by machine, as parseSshHosts gives them. The person has just saved the settings, so a
   *  machine that could not be read is tried again now. */
  configure(hosts: ReadonlyMap<string, string>): void {
    this.hosts = hosts
    for (const slot of this.slots.values()) if (slot.failures > 0) slot.due = 0
  }

  /** Starts what is due, only while `active` (a panel is open). */
  tick(targets: readonly SshTarget[], active: boolean): void {
    if (this.stopped) return
    const aliases = this.aliasesOf(targets)
    // Told only once every slot is as it should be: a machine linked to another alias is never
    // seen without one.
    const changed = new Set<string>()
    for (const [id, slot] of this.slots) {
      if (aliases.get(id) === slot.alias) continue
      // Unlinked, linked to another alias, or no longer paired: nothing it said stands.
      this.slots.delete(id)
      if (targets.some((target) => target.id === id)) changed.add(id)
    }
    for (const [id, alias] of aliases) {
      if (this.slots.has(id)) continue
      changed.add(id)
      this.slots.set(id, { alias, due: 0, failures: 0, running: false, problem: null, answer: null, at: 0, fullAt: Number.NEGATIVE_INFINITY, unnamed: 0 })
    }
    for (const id of changed) this.onChange(id)
    if (!active) return
    const now = this.now()
    const due = targets.flatMap(({ id, wanted }) => {
      const slot = this.slots.get(id)
      return wanted && slot && !slot.running && slot.due <= now ? [{ id, slot }] : []
    })
    due.sort((a, b) => a.slot.due - b.slot.due)
    let room = MAX_RUNNING - [...this.slots.values()].filter((slot) => slot.running).length
    for (const { id, slot } of due) {
      if (room-- <= 0) break
      void this.read(id, slot)
    }
  }

  /** Entries of the setting that stand for no paired machine, or for several of one name. */
  unmatched(targets: readonly SshTarget[]): string[] {
    const named = (key: string): number => targets.filter(({ id, name }) => id.toLowerCase() === key || name.trim().toLowerCase() === key).length
    return [...this.hosts.keys()].filter((key) => named(key) !== 1)
  }

  readingOf(id: string): SshReading | null {
    const slot = this.slots.get(id)
    if (!slot?.answer) return null
    const { specs, host, devices } = slot.answer
    return { at: slot.at, specs, host, devices }
  }

  /** Whether the person linked this machine to an alias. */
  linked(id: string): boolean {
    return this.slots.has(id)
  }

  problemOf(id: string): string | null {
    return this.slots.get(id)?.problem ?? null
  }

  stop(): void {
    this.stopped = true
    this.runner.stop()
  }

  /** The alias of each machine linked to one: by its id, else by its name where no other machine
   *  has the same. */
  private aliasesOf(targets: readonly SshTarget[]): Map<string, string> {
    const out = new Map<string, string>()
    if (this.hosts.size === 0) return out
    for (const { id, name } of targets) {
      const key = name.trim().toLowerCase()
      const alone = targets.filter((other) => other.name.trim().toLowerCase() === key).length === 1
      const alias = this.hosts.get(id.toLowerCase()) ?? (alone ? this.hosts.get(key) : undefined)
      if (alias) out.set(id, alias)
    }
    return out
  }

  private async read(id: string, slot: Slot): Promise<void> {
    slot.running = true
    const started = this.now()
    const full = started - slot.fullAt >= STATIC_MS || (slot.answer?.amdUnnamed === true && slot.unnamed < NAME_TRIES)
    let result: CommandResult
    try {
      result = await this.runner.run(slot.alias, full)
    } catch (error) {
      result = { code: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 0, spawnError: error instanceof Error ? error.message : String(error) }
    }
    slot.running = false
    // Unlinked or stopped meanwhile.
    if (this.stopped || this.slots.get(id) !== slot) return
    const now = this.now()
    const answer = result.timedOut || result.truncated || result.spawnError ? null : parseSshAnswer(result.stdout, slot.answer?.amdStatic)
    if (!answer) {
      slot.failures += 1
      slot.problem = failureOf(result)
      slot.due = now + (needsPerson(result) ? SSH_RETRY_MAX_MS : Math.min(SSH_RETRY_MAX_MS, SSH_RETRY_MS * 2 ** Math.min(10, slot.failures - 1)))
      this.onChange(id)
      return
    }
    slot.failures = 0
    slot.problem = answer.unread ? t(answer.unread === 'amd' ? 'cli.sshNoAmdSmi' : 'cli.sshNoNvidiaSmi') : null
    slot.due = Math.max(started + SSH_INTERVAL_MS, now + SSH_INTERVAL_MS / 2)
    // What the machine is comes only with a full answer, and stands until the next one.
    slot.answer = full || !slot.answer ? answer : { ...answer, specs: slot.answer.specs, host: slot.answer.host }
    slot.at = now
    if (full) {
      slot.fullAt = started
      slot.unnamed = answer.amdUnnamed ? slot.unnamed + 1 : 0
    }
    this.onChange(id)
  }
}

// --- this computer's ssh ---------------------------------------------------------------------

/** Where `ssh` may be: PATH (full paths only), then where systems keep it. On Windows its own
 *  OpenSSH comes first, which finds keys held by the Windows agent; Git's does not. */
export function sshCandidates(env: { platform: string; pathEnv?: string | null; systemRoot?: string | null }): string[] {
  const windows = env.platform === 'win32'
  const p = windows ? path.win32 : path.posix
  const name = windows ? 'ssh.exe' : 'ssh'
  const dirs = (env.pathEnv ?? '').split(windows ? ';' : ':').filter((dir) => dir && p.isAbsolute(dir))
  const own = windows ? [p.join(env.systemRoot || 'C:\\Windows', 'System32', 'OpenSSH')] : []
  const usual = windows ? [] : ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/run/current-system/sw/bin']
  return [...new Set([...own, ...dirs, ...usual].map((dir) => p.join(dir, name)))]
}

/** Where a Linux desktop's key agent listens, under /run/user/<uid>. */
const AGENT_SOCKETS = ['ssh-agent.socket', 'openssh_agent', 'gcr/ssh', 'keyring/ssh', 'gnupg/S.gpg-agent.ssh'] as const

/**
 * The person's own ssh. Orca starts a plugin's worker with only a few variables, and SSH_AUTH_SOCK
 * is not one of them, so a key held by an agent would be refused: the agent is found again as the
 * desktop has it (macOS: `launchctl getenv`; Linux: the systemd session's, else its usual sockets). An alias whose config names
 * an IdentityAgent or a key file needs none of this.
 */
export function createSshRunner(
  options: {
    platform?: string
    env?: NodeJS.ProcessEnv
    uid?: number | null
    exists?: (file: string) => boolean
    runnable?: (file: string, platform: string) => boolean
    createRunner?: typeof createProcessRunner
  } = {}
): SshRunner {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const uid = options.uid === undefined ? (process.getuid?.() ?? null) : options.uid
  const exists = options.exists ?? existsSync
  const runnable = options.runnable ?? isRunnable
  const create = options.createRunner ?? createProcessRunner
  const live = new Set<{ stop: () => void }>()
  /** The agent last found, for as long as ssh gets in with it; none is looked for again each time. */
  let found: string | null = null
  let stopped = false
  const read = (name: string): string | undefined => {
    const key = Object.keys(env).find((k) => (platform === 'win32' ? k.toUpperCase() === name.toUpperCase() : k === name))
    return key === undefined ? undefined : env[key]
  }
  const runWith = async (file: string, args: readonly string[], childEnv: NodeJS.ProcessEnv, timeoutMs: number): Promise<CommandResult> => {
    const runner = create(() => file, { env: childEnv, platform, maxOutputBytes: 2 * AMD_SMI_MAX_BYTES })
    live.add(runner)
    try {
      return await runner.run(args, { timeoutMs })
    } finally {
      live.delete(runner)
    }
  }
  const agent = async (): Promise<string | null> => {
    if (read('SSH_AUTH_SOCK')) return null
    if (platform === 'darwin') {
      const out = await runWith('/bin/launchctl', ['getenv', 'SSH_AUTH_SOCK'], env, 2_000)
      const socket = out.code === 0 ? out.stdout.trim() : ''
      return path.posix.isAbsolute(socket) ? socket : null
    }
    if (platform === 'linux' && uid !== null) {
      // What the person's own session uses, where it says; several agents may be listening, and only
      // one of them has the keys.
      const out = await runWith('/usr/bin/systemctl', ['--user', 'show-environment'], { ...env, XDG_RUNTIME_DIR: `/run/user/${uid}` }, 2_000)
      const told = /^SSH_AUTH_SOCK=(\/[^\s$'"]+)$/m.exec(out.stdout)?.[1]
      return [...(told ? [told] : []), ...AGENT_SOCKETS.map((name) => `/run/user/${uid}/${name}`)].find((socket) => exists(socket)) ?? null
    }
    return null
  }
  return {
    run: async (alias, full) => {
      const failed = (spawnError: string): CommandResult => ({ code: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 0, spawnError })
      const file = sshCandidates({ platform, pathEnv: read('PATH'), systemRoot: read('SystemRoot') }).find((candidate) => runnable(candidate, platform))
      if (!file) return failed(t('cli.sshMissing'))
      if (found === null || !exists(found)) found = await agent()
      const socket = found
      if (stopped) return failed(t('cli.sshAnswer'))
      // Windows' ssh looks for its system-wide config under ProgramData.
      const more = platform === 'win32' && !read('ProgramData') ? { ProgramData: `${read('SystemDrive') || 'C:'}\\ProgramData` } : {}
      const result = await runWith(file, sshArgs(alias, full), { ...env, ...more, ...(socket ? { SSH_AUTH_SOCK: socket } : {}) }, SSH_TIMEOUT_MS)
      // It may have been the wrong agent of several: looked for afresh next time.
      if (result.code !== 0) found = null
      return result
    },
    stop: () => {
      stopped = true
      for (const runner of [...live]) runner.stop()
    }
  }
}
