// A Windows computer's network, disk, GPU, battery and thermal zone, read without elevation. All
// but the disk's space are asked of the one resident PowerShell (src/win-host.ts), which reads
// them from .NET:
//
//   network   `net` every reading (5 s), for the adapter that is up and has a default gateway:
//             bytes in and out per second from the adapter's cumulative 64-bit counters
//   disk      `statfs` of the system drive about once a minute (no request): the volume's size,
//             and used = size − what is free to this user;
//             `disk` about every 20 s: bytes read and written per second over every physical
//             disk, from the PhysicalDisk counters' cumulative totals
//   GPU       `gpu` about every 30 s: the "GPU Engine" counters' utilisation between two
//             requests, the busiest GPU when there are several; none before Windows 10 1709
//   battery   `bat` about once a minute: power line, charge, charging or not, time remaining
//   temp      `temp` about every 30 s: the hottest ACPI thermal zone, which may not be the CPU's
//             own sensor; and, on a computer with no battery, nvidia-smi.exe about every 30 s, run
//             by itself rather than through PowerShell: the hottest NVIDIA GPU, and each one's
//             utilisation, memory, clocks and power. A laptop's is not
//             asked: its NVIDIA GPU sleeps while the integrated one works, and nvidia-smi would
//             wake it, which Windows gives no plain way to tell beforehand. Other GPUs' sensors
//             are only reached through native code (see src/win-host.ts)
//   memory    `mem` every reading: what Task Manager's memory page shows besides "In use"
//             (available, committed, cached, paged and non-paged pool)
//
// What is read less often than every reading is carried until the next read, with its age; a
// read that fails carries the last value for a while longer, then the value is dropped. Every
// answer is parsed defensively: a figure out of shape is left out, never guessed.
//
// Cost (src/win-host.ts has the figures): once PowerShell is running, a refresh is answered in 10
// to 50 ms, on a desktop with an RTX 4090 too, where `gpu` reads about 1,300 engine counters. The
// GPU figure matched Windows' own counters and nvidia-smi under load there (50% against 50%).
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { NVIDIA_SMI_MAX_BYTES, NvidiaQuery, parseNvidiaDevices } from './gpu-devices.ts'
import { parseNvidiaSmiTemp } from './linux-system.ts'
import { createRunBounded, type ExecFile, type ExecResult } from './mac-memory.ts'
import { diskSpaceOf, due, heldTemp, interfaceLabel, MAX_VOLUMES, plausibleTemp, realStatfs, SYSTEM_CADENCE, systemSnapshot, VOLUME_NAME_MAX, type Held, type StatFs } from './mac-system.ts'

export { interfaceLabel }
import type { BatteryReading, GpuDevice, MacSystem, NetReading, TempReading, WinMemory, VolumeReading } from './model.ts'
import { PowerShellHost, programFiles, readEnv, systemRoot } from './win-host.ts'

/** How long PowerShell has to answer one request. Long, because a slow answer costs nothing
 *  (readings are never waited for) while giving up kills PowerShell, and its first use of the
 *  performance counters can take seconds. */
const REQUEST_TIMEOUT_MS = 10_000
/** The memory figures are dropped once this old (a reading is every 5 s). */
const WIN_MEMORY_MAX_AGE_MS = 12_000
/** Longest adapter name kept to tell one adapter from another; Windows allows 255 characters. */
const ADAPTER_NAME_MAX = 256

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** A count as JSON carries it: a whole number from 0 up that a double holds exactly. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** `net`'s answer, `{ n, rx, tx }`: the adapter's name as Windows has it and its cumulative
 *  bytes received and sent; null when out of shape. */
export function parseNetAnswer(answer: unknown): { name: string; rx: number; tx: number } | null {
  const a = record(answer)
  if (!a || typeof a.n !== 'string' || a.n === '' || !isCount(a.rx) || !isCount(a.tx)) return null
  return { name: a.n.slice(0, ADAPTER_NAME_MAX), rx: a.rx, tx: a.tx }
}


/** `disk`'s answer, `{ r, w }`: cumulative bytes read and written over every physical disk. */
export function parseDiskAnswer(answer: unknown): { read: number; write: number } | null {
  const a = record(answer)
  return a && isCount(a.r) && isCount(a.w) ? { read: a.r, write: a.w } : null
}

/** `gpu`'s answer, `{ p }`: the busiest GPU's utilisation, 0 to 100, as a whole number; null when
 *  there is none (no such counters, or the first request) or it is out of shape. */
export function parseGpuAnswer(answer: unknown): number | null {
  const p = record(answer)?.p
  return typeof p === 'number' && p >= 0 && p <= 100 ? Math.round(p) : null
}

/** `temp`'s answer, `{ z }`: the hottest thermal zone, in kelvin, as a zone's figure (`cpuZone`);
 *  null when out of range. */
export function parseTempAnswer(answer: unknown): TempReading | null {
  const a = record(answer)
  const zone = a && typeof a.z === 'number' ? plausibleTemp(a.z - 273.15) : null
  return zone === null ? null : { cpuC: zone, gpuC: null, cpuZone: true }
}

/** Where NVIDIA's driver puts nvidia-smi.exe: System32 (drivers since 2019), else NVSMI under
 *  Program Files (older ones). Run by its full path, so nothing on PATH can stand in for it. */
export function nvidiaSmiPaths(env: NodeJS.ProcessEnv): string[] {
  return [path.win32.join(systemRoot(env), 'System32', 'nvidia-smi.exe'), path.win32.join(programFiles(env), 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe')]
}
/**
 * The environment nvidia-smi runs in: the worker's own, as qprocess has (a Windows program may
 * not start without SystemRoot), with `ProgramFiles` added when neither it nor `ProgramW6432`
 * has a value. Orca starts a plugin's worker with only a few variables (PATH, SystemRoot,
 * SystemDrive and the like), and without either of those NVML does not start: nvidia-smi
 * prints "Failed to initialize NVML: Unknown Error", run from the worker of a Windows 11
 * desktop with an RTX 4090, while from a terminal it answers.
 */
export function nvidiaSmiEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const own = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'))
  if (readEnv(env, 'ProgramFiles') || readEnv(env, 'ProgramW6432')) return own
  // Without a copy of the name in another case, which would leave two.
  for (const key of Object.keys(own)) if (key.toUpperCase() === 'PROGRAMFILES') delete own[key]
  return { ...own, ProgramFiles: programFiles(env) }
}
/** nvidia-smi's own runner, apart from every other reader's. */
export const nvidiaRunBounded: ExecFile = createRunBounded()
/** nvidia-smi starts its driver library each run: a few hundred ms, more the first time. */
const NVIDIA_SMI_TIMEOUT_MS = 5_000
/** Runs in a row that gave no temperature before nvidia-smi is asked only every
 *  NVIDIA_RETRY_MS (a driver that cannot reach its GPU, or a run that times out). */
export const NVIDIA_TRIES = 3
export const NVIDIA_RETRY_MS = 10 * 60_000

/** Whether nvidia-smi could not be started from `file` at all: it is not there (no NVIDIA
 *  driver), or not this user's to run. */
function isMissing(error: ExecResult['error']): boolean {
  const code = error?.code
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM'
}

/** Physical memory or a commit limit beyond this is nonsense (Windows' limit is 128 TB). */
const MAX_MEMORY_BYTES = 2 ** 50

/** `mem`'s answer, `{ a, c, cl, pp, np, k }`: available bytes, the commit charge and limit, paged
 *  and non-paged pool, and the standby and modified lists; null without an available figure. */
export function parseMemAnswer(answer: unknown): WinMemory | null {
  const a = record(answer)
  const bytes = (value: unknown): number | null => (isCount(value) && value <= MAX_MEMORY_BYTES ? value : null)
  const available = a ? bytes(a.a) : null
  if (!a || available === null) return null
  const commitLimit = bytes(a.cl)
  const committed = bytes(a.c)
  return {
    available,
    committed: committed !== null && (commitLimit === null || committed <= commitLimit) ? committed : null,
    commitLimit,
    cached: bytes(a.k),
    pagedPool: bytes(a.pp),
    nonPagedPool: bytes(a.np)
  }
}

/** BatteryChargeStatus: flags, except that 255 is "unknown" and not all of them at once. */
const BATTERY_FLAG = { charging: 8, noBattery: 128, unknown: 255 } as const
/** More minutes than this is no estimate (a beacon carries no more either). */
const MAX_MINUTES = 100_000

/**
 * `bat`'s answer, `{ line, flag, pct, secs }`, as .NET's PowerStatus has them: the power line
 * (0 offline, 1 online, 255 unknown), BatteryChargeStatus, the charge in percent and the seconds
 * the battery has left (−1 when Windows has no estimate). Null when out of shape, or when Windows
 * does not know the battery's status at all: .NET reports the charge as 100% then.
 */
export function parseBatteryAnswer(answer: unknown): BatteryReading | null {
  const a = record(answer)
  if (!a) return null
  const { line, flag, pct, secs } = a
  if (!isCount(flag) || flag >= BATTERY_FLAG.unknown) return null
  if (flag & BATTERY_FLAG.noBattery) return { present: false, percent: null, state: null, source: line === 1 ? 'ac' : null, minutesRemaining: null }
  const percent = typeof pct === 'number' && pct >= 0 && pct <= 100 ? Math.round(pct) : null
  // Windows has no "charged": on the power line and not charging is charged at 100%, and held
  // below it otherwise (a charge limit, or a charger too weak).
  let state: BatteryReading['state'] = null
  if (flag & BATTERY_FLAG.charging) state = 'charging'
  else if (line === 0) state = 'discharging'
  else if (line === 1) state = percent === 100 ? 'charged' : 'not-charging'
  const minutes = state === 'discharging' && typeof secs === 'number' && secs > 0 ? Math.round(secs / 60) : null
  return {
    present: true,
    percent,
    state,
    source: line === 1 ? 'ac' : line === 0 ? 'battery' : null,
    minutesRemaining: minutes !== null && minutes <= MAX_MINUTES ? minutes : null
  }
}

/** How many rows of `vol`'s answer are looked at: the host sends at most this many. */
const VOL_ROWS_MAX = 32

/**
 * `vol`'s answer, [{ n, l, s, f }]: each local fixed volume, where it is mounted (a drive root,
 * `D:\`, or a folder, `C:\Mounts\Data\`), its label, size and free space, as volumes named as
 * Explorer names them ("Data (D:)", "C:" with no label; a volume in a folder by its label, else
 * its folder), the system drive (`systemRoot`) first and marked main, then at most MAX_VOLUMES.
 * Labels and folders are a person's text: bounded, one line.
 */
export function parseVolAnswer(answer: unknown, systemRoot: string): VolumeReading[] {
  if (!Array.isArray(answer)) return []
  const out: VolumeReading[] = []
  const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()
  for (const row of answer.slice(0, VOL_ROWS_MAX)) {
    if (!row || typeof row !== 'object') continue
    const { n, l, s, f } = row as Record<string, unknown>
    if (typeof n !== 'string' || n.length > 260 || !/^[A-Za-z]:\\(?:[^\\\u0000-\u001f][^\u0000-\u001f]*\\)?$/.test(n)) continue
    if (typeof s !== 'number' || !Number.isSafeInteger(s) || s <= 0 || typeof f !== 'number' || !Number.isSafeInteger(f) || f < 0 || f > s) continue
    const root = n.length === 3
    const label = typeof l === 'string' ? oneLine(l) : ''
    const where = root ? n.slice(0, 2).toUpperCase() : oneLine(n.slice(0, -1))
    const name = root ? (label ? `${label.slice(0, VOLUME_NAME_MAX - 5)} (${where})` : where) : label || where
    if (!name) continue
    const main = n.toUpperCase() === systemRoot.toUpperCase()
    out.push({ name: name.slice(0, VOLUME_NAME_MAX), totalBytes: s, usedBytes: s - f, ...(main ? { main: true } : {}) })
  }
  return out.sort((a, b) => Number(b.main === true) - Number(a.main === true)).slice(0, MAX_VOLUMES)
}

/** The root of the drive Windows is on (`SystemDrive`), `C:\` when the variable is not a drive. */
export function systemDriveRoot(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'SYSTEMDRIVE')
  const drive = key === undefined ? undefined : env[key]
  return `${drive !== undefined && /^[A-Za-z]:$/.test(drive) ? drive : 'C:'}\\`
}



/**
 * Reads a Windows computer's network, disk, GPU, battery and thermal zone, each on its own
 * cadence. `refresh()` asks PowerShell for what is due (with every reading); `snapshot()` gives
 * what is known now, with ages. Never throws; on any other platform it asks nothing and
 * `snapshot()` is null. The PowerShell host is shared with the process list
 * (src/win-processes.ts), so it is handed in and never stopped here.
 */
export class WindowsSystemReader {
  private readonly host: Pick<PowerShellHost, 'request'>
  private readonly mono: () => number
  private readonly statfs: StatFs
  private readonly platform: string
  private readonly spacePath: string
  /** False while optional work should wait: disk traffic, the GPU and the thermal zone are not
   *  asked for then, and what they last read is carried until it is too old. */
  private readonly heavyAllowed: () => boolean
  private netCounters: { name: string; rx: number; tx: number; at: number } | null = null
  private net: Held<NetReading> | null = null
  private diskCounters: { read: number; write: number; at: number } | null = null
  private diskIo: Held<{ read: number | null; write: number | null }> | null = null
  private diskIoTriedAt = Number.NEGATIVE_INFINITY
  private gpu: Held<number> | null = null
  private gpuTriedAt = Number.NEGATIVE_INFINITY
  private gpuAsked = false
  private temp: Held<TempReading> | null = null
  private tempTriedAt = Number.NEGATIVE_INFINITY
  /** nvidia-smi's hottest GPU (a computer with no battery only), the places it may be that are
   *  still worth trying, and its runs in a row that gave no temperature. */
  private nvidiaTemp: Held<number | null> | null = null
  private readonly nvidia = new NvidiaQuery()
  private devices: Held<GpuDevice[]> | null = null
  private nvidiaTriedAt = Number.NEGATIVE_INFINITY
  private nvidiaPaths: string[]
  private nvidiaFailures = 0
  private readonly exec: ExecFile
  private readonly childEnv: Record<string, string>
  private battery: Held<BatteryReading> | null = null
  private batteryTriedAt = Number.NEGATIVE_INFINITY
  private space: Held<{ total: number; used: number }> | null = null
  private volumes: Held<VolumeReading[]> | null = null
  private volumesTriedAt = Number.NEGATIVE_INFINITY
  private memory: Held<WinMemory> | null = null
  private spaceTriedAt = Number.NEGATIVE_INFINITY
  private running: Promise<void> | null = null

  constructor(
    options: {
      host?: Pick<PowerShellHost, 'request'>
      mono?: () => number
      statfs?: StatFs
      platform?: string
      env?: NodeJS.ProcessEnv
      heavyAllowed?: () => boolean
      /** Runs nvidia-smi (a test seam). */
      exec?: ExecFile
    } = {}
  ) {
    this.platform = options.platform ?? process.platform
    this.host = options.host ?? new PowerShellHost({ platform: this.platform })
    this.mono = options.mono ?? (() => performance.now())
    this.statfs = options.statfs ?? realStatfs
    this.spacePath = systemDriveRoot(options.env ?? process.env)
    this.heavyAllowed = options.heavyAllowed ?? (() => true)
    this.exec = options.exec ?? nvidiaRunBounded
    const env = options.env ?? process.env
    this.nvidiaPaths = nvidiaSmiPaths(env)
    this.childEnv = nvidiaSmiEnv(env)
  }

  /** Reads what is due. A refresh still running is joined, not started again. */
  refresh(): Promise<void> {
    if (this.platform !== 'win32') return Promise.resolve()
    this.running ??= this.readDue()
      .catch(() => undefined)
      .finally(() => {
        this.running = null
      })
    return this.running
  }

  /** What is known now: each part with its age, or null where there is nothing young enough. */
  snapshot(): MacSystem | null {
    if (this.platform !== 'win32') return null
    const now = this.mono()
    const system = systemSnapshot({ net: this.net, diskIo: this.diskIo, space: this.space, volumes: this.volumes, gpu: this.gpu, devices: [this.devices], battery: this.battery, temp: heldTemp(this.temp, this.nvidiaTemp, now) }, now)
    const memory = this.memory
    const age = memory ? Math.max(0, Math.round(now - memory.at)) : null
    if (!memory || age === null || age > WIN_MEMORY_MAX_AGE_MS) return system
    return { ...system, winMemory: age >= 1_000 ? { ...memory.value, ageMs: age } : memory.value }
  }


  private async readDue(): Promise<void> {
    const now = this.mono()
    const heavy = this.heavyAllowed()
    // PowerShell answers one request at a time, in the order asked. The network first: it reads no
    // performance counters, so a new PowerShell has answered something before any counter read
    // can stall, which is what lets the host leave a stalling command alone (src/win-host.ts).
    const jobs: Promise<void>[] = [this.readNet(), this.readMemory()]
    if (heavy && due(this.diskIoTriedAt, now, SYSTEM_CADENCE.diskIoMs)) jobs.push(this.readDiskIo(now))
    if (heavy && due(this.gpuTriedAt, now, SYSTEM_CADENCE.gpuMs)) jobs.push(this.readGpu(now))
    if (due(this.batteryTriedAt, now, SYSTEM_CADENCE.batteryMs)) jobs.push(this.readBattery(now))
    if (due(this.spaceTriedAt, now, SYSTEM_CADENCE.spaceMs)) this.readSpace(now)
    if (due(this.volumesTriedAt, now, SYSTEM_CADENCE.spaceMs)) jobs.push(this.readVolumes(now))
    // Asked last, so no other reading waits behind a thermal zone that is slow to answer.
    if (heavy && due(this.tempTriedAt, now, SYSTEM_CADENCE.tempMs)) jobs.push(this.readTemp(now))
    // Not through PowerShell, so it holds up none of its answers; only on a computer known to
    // have no battery, whose NVIDIA GPU never sleeps for the integrated one.
    const nvidiaEvery = this.nvidiaFailures >= NVIDIA_TRIES ? NVIDIA_RETRY_MS : SYSTEM_CADENCE.tempMs
    if (heavy && this.battery?.value.present === false && this.nvidiaPaths.length > 0 && due(this.nvidiaTriedAt, now, nvidiaEvery)) jobs.push(this.readNvidia(now))
    await Promise.all(jobs)
  }

  /** Every fixed volume (parseVolAnswer), the system drive first. Kept as it was only when the
   *  host gave no list: a drive taken out goes at once. */
  private async readVolumes(now: number): Promise<void> {
    this.volumesTriedAt = now
    const answer = await this.ask('vol')
    if (!Array.isArray(answer)) return
    this.volumes = { value: parseVolAnswer(answer, this.spacePath), at: now }
  }

  private async ask(command: string): Promise<unknown> {
    try {
      return await this.host.request(command, REQUEST_TIMEOUT_MS)
    } catch {
      return null
    }
  }

  private async readMemory(): Promise<void> {
    const memory = parseMemAnswer(await this.ask('mem'))
    if (memory) this.memory = { value: memory, at: this.mono() }
  }

  private async readNet(): Promise<void> {
    // No answer is a failed read or no adapter with a default gateway (offline): either way
    // there is nothing to show, and what was shown grows old.
    const counters = parseNetAnswer(await this.ask('net'))
    const at = this.mono()
    if (!counters) return
    const last = this.netCounters
    let rates: { rx: number; tx: number } | null = null
    // By the name Windows has, not the label made of it: two adapters can share a label.
    if (last && last.name === counters.name && counters.rx >= last.rx && counters.tx >= last.tx) {
      const seconds = (at - last.at) / 1000
      if (seconds >= 0.5) rates = { rx: Math.round((counters.rx - last.rx) / seconds), tx: Math.round((counters.tx - last.tx) / seconds) }
    }
    this.netCounters = { ...counters, at }
    this.net = { value: { iface: interfaceLabel(counters.name), rxBytesPerSec: rates?.rx ?? null, txBytesPerSec: rates?.tx ?? null }, at }
  }

  private async readDiskIo(now: number): Promise<void> {
    this.diskIoTriedAt = now
    const counters = parseDiskAnswer(await this.ask('disk'))
    const at = this.mono()
    if (!counters) return
    const last = this.diskCounters
    this.diskCounters = { ...counters, at }
    if (!last) return
    const seconds = (at - last.at) / 1000
    if (!(seconds >= 0.5)) return
    // The totals are over the disks there are now, so one falls when a disk is taken out: no
    // rate from a total that went back.
    const rate = (before: number, after: number): number | null => (after >= before ? Math.round((after - before) / seconds) : null)
    const read = rate(last.read, counters.read)
    const write = rate(last.write, counters.write)
    this.diskIo = read === null && write === null ? null : { value: { read, write }, at }
  }

  private async readGpu(now: number): Promise<void> {
    this.gpuTriedAt = now
    const percent = parseGpuAnswer(await this.ask('gpu'))
    if (percent !== null) this.gpu = { value: percent, at: this.mono() }
    // PowerShell's first answer is always null: it has only then taken the samples the next is
    // worked out from. So the second is asked for with the next reading, not half a minute on.
    // Once only: a computer without these counters answers null every time.
    else if (!this.gpuAsked) this.gpuTriedAt = Number.NEGATIVE_INFINITY
    this.gpuAsked = true
  }

  private async readTemp(now: number): Promise<void> {
    this.tempTriedAt = now
    const temp = parseTempAnswer(await this.ask('temp'))
    if (temp) this.temp = { value: temp, at: this.mono() }
  }

  /** The hottest NVIDIA GPU, from the first place nvidia-smi is. One that is not there is not
   *  tried again; with none left, nvidia-smi is never run. */
  private async readNvidia(now: number): Promise<void> {
    this.nvidiaTriedAt = now
    while (this.nvidiaPaths.length > 0) {
      const out = await this.nvidia.run(this.exec, this.nvidiaPaths[0]!, { timeout: NVIDIA_SMI_TIMEOUT_MS, maxBuffer: NVIDIA_SMI_MAX_BYTES, env: this.childEnv })
      if (isMissing(out.error)) {
        this.nvidiaPaths.shift()
        continue
      }
      const c = out.error ? null : parseNvidiaSmiTemp(out.stdout)
      this.nvidiaFailures = c === null ? this.nvidiaFailures + 1 : 0
      // A run that gives nothing carries the last figure until it is too old.
      if (c !== null) this.nvidiaTemp = { value: c, at: this.mono() }
      const listed = out.error ? null : parseNvidiaDevices(out.stdout)
      if (listed && listed.length > 0) this.devices = { value: listed, at: this.mono() }
      return
    }
  }

  private async readBattery(now: number): Promise<void> {
    this.batteryTriedAt = now
    const battery = parseBatteryAnswer(await this.ask('bat'))
    if (battery) this.battery = { value: battery, at: this.mono() }
  }

  private readSpace(now: number): void {
    this.spaceTriedAt = now
    let space: { total: number; used: number } | null = null
    try {
      space = diskSpaceOf(this.statfs(this.spacePath))
    } catch {
      space = null
    }
    if (space) this.space = { value: space, at: now }
  }
}

