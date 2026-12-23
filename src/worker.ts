// Fleet Monitor's worker. Orca runs it as a resident worker (the plugin has a status bar item),
// so it keeps sampling, beaconing and polling for as long as the plugin is enabled.
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import type { OrcaWorkerApi } from 'orca/worker'
import { isPluginVersion } from './bounds.ts'
import { createProcessRunner, resolveCli, workerCliEnvironment } from './cli.ts'
import { readCoreGroups } from './core-groups.ts'
import { LinuxProcessSampler } from './linux-processes.ts'
import { LinuxSystemReader } from './linux-system.ts'
import { MacMemoryReader } from './mac-memory.ts'
import { MacSystemReader } from './mac-system.ts'
import { ProcessSampler } from './processes.ts'
import { startFleetMonitor, type FleetMonitor, type MonitorDeps, type ProcessSource } from './monitor.ts'
import { LocalSampler, realOs, type SystemReader } from './sampler.ts'
import { osLocales } from './language.ts'
import { readSpecs } from './specs.ts'
import { createSshRunner } from './ssh.ts'
import { createStar } from './star.ts'
import { PowerShellHost } from './win-host.ts'
import { WindowsOwners } from './win-owners.ts'
import { WindowsProcessSampler } from './win-processes.ts'
import { WindowsSystemReader } from './win-system.ts'

/** What to call this computer until Orca's own name for it arrives (`orca host list`): the
 *  hostname up to its first dot (`build-box.local` and `desk.localdomain` lose their suffix). */
export function localMachineName(hostname = os.hostname()): string {
  const trimmed = hostname.trim()
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed) || trimmed.includes(':')) return trimmed || 'This machine'
  return trimmed.split('.')[0] || 'This machine'
}

/** How far the wall clock may run ahead of the monotonic one between two readings before it is
 *  taken for a real jump (the machine slept, or the clock was set forward) and followed. */
const WALL_JUMP_MS = 1_000

/**
 * The worker's clock: wall time when it starts, then moved on by the monotonic clock, so it never
 * goes back. Polling is scheduled on it and history is stamped with it, so a wall clock set back
 * (by NTP or by hand) neither stops polling until the old time comes round again nor folds new
 * readings in among old ones. When the wall clock runs ahead of the monotonic one by more than a
 * second (sleep pauses the monotonic clock; or the clock was set forward) it follows, so readings
 * from before a sleep age out of the 30 minutes as they should. Panels work out its offset from
 * their own clock from each answer's `generatedAt`.
 */
export function steadyClock(wall: () => number = Date.now, mono: () => number = () => performance.now()): () => number {
  let lastWall = wall()
  let lastMono = mono()
  let current = lastWall
  return () => {
    const w = wall()
    const m = mono()
    const dWall = w - lastWall
    const dMono = Math.max(0, m - lastMono)
    lastWall = w
    lastMono = m
    current += dWall - dMono > WALL_JUMP_MS ? dWall : dMono
    return Math.floor(current)
  }
}

/** The real clock, timers, sampler and CLI. Timers are unref'd so they never hold Node open. */
export function realDeps(): MonitorDeps {
  const unref = (handle: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> => {
    handle.unref?.()
    return handle
  }
  // On a Mac, each sample also reads memory as Activity Monitor counts it (one vm_stat, one sysctl).
  // On a Mac, Linux and Windows it reads network, disk, GPU, battery and temperatures on their own
  // cadences, and the process list when asked: each platform has its own readers
  // (src/mac-system.ts and src/processes.ts, src/linux-*.ts, src/win-*.ts). Any other platform has
  // neither.
  const platform = os.platform()
  const mac = platform === 'darwin'
  const memory = mac ? new MacMemoryReader({ osTotal: () => os.totalmem() }) : null
  const own: { sampler: LocalSampler | null } = { sampler: null }
  const cores = (): number => os.cpus().length
  // Windows: one PowerShell process answers both readers (src/win-host.ts); nothing starts until
  // the first reading is asked for.
  const host = platform === 'win32' ? new PowerShellHost() : null
  let system: SystemReader | null = null
  let processes: ProcessSource | null = null
  if (mac) {
    // The I/O Kit reads wait while macOS memory pressure is critical.
    system = new MacSystemReader({ heavyAllowed: () => own.sampler?.latest()?.macMemory?.pressure !== 'critical' })
    processes = new ProcessSampler({ cores })
  } else if (platform === 'linux') {
    system = new LinuxSystemReader()
    processes = new LinuxProcessSampler({ cores })
  } else if (host) {
    system = new WindowsSystemReader({ host })
    processes = new WindowsProcessSampler({ host, cores, owners: new WindowsOwners() })
  }
  const sampler = new LocalSampler(realOs, memory, undefined, {}, system)
  own.sampler = sampler
  // Once per worker start; until it answers (and wherever there is no split) cores are one group.
  void readCoreGroups(os.platform(), os.cpus().length).then((groups) => sampler.setCoreGroups(groups))
  void readSpecs(platform).then((specs) => sampler.setSpecs(specs))
  const ownFile = workerFile()
  return {
    now: steadyClock(),
    setInterval: (fn, ms) => unref(setInterval(fn, ms)),
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
    setTimeout: (fn, ms) => unref(setTimeout(fn, ms)),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    sampler,
    resolveCli: (override) => resolveCli(workerCliEnvironment(override)),
    createRunner: (cliPath) => createProcessRunner(cliPath, { pluginFile: ownFile }),
    localName: () => localMachineName(),
    runId: () => randomBytes(4).toString('hex'),
    workerFile: ownFile,
    declaredCommands: declaredCommands(),
    version: pluginVersion(),
    processes,
    dispose: () => host?.stop(),
    star: createStar({ pluginFile: ownFile }),
    ssh: createSshRunner(),
    wall: Date.now,
    osLocales
  }
}

function workerFile(): string | null {
  try {
    return fileURLToPath(import.meta.url)
  } catch {
    return null
  }
}

/** The worker commands this copy's manifest declares. Orca stops a worker that registers any
 *  other, so registering follows the manifest; anything unreadable means none. */
export function declaredCommands(read: () => string = () => readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')): string[] {
  try {
    const manifest = JSON.parse(read()) as { contributes?: { commands?: unknown } }
    const list = manifest.contributes?.commands
    return Array.isArray(list)
      ? list
          .filter((c): c is { id: string } => !!c && typeof c === 'object' && typeof c.id === 'string' && !('action' in c))
          .map((c) => c.id)
      : []
  } catch {
    return []
  }
}

/** This copy's version, from its manifest, so the panel can say which one is running; null when
 *  the manifest cannot be read or its version is not a semantic version (isPluginVersion). */
export function pluginVersion(read: () => string = () => readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')): string | null {
  try {
    const version = (JSON.parse(read()) as { version?: unknown }).version
    return isPluginVersion(version) ? version : null
  } catch {
    return null
  }
}

let monitor: FleetMonitor | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  await monitor?.stop()
  monitor = await startFleetMonitor(orca, realDeps())
}

export async function deactivate(): Promise<void> {
  const current = monitor
  monitor = null
  await current?.stop()
}
