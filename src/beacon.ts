// The beacon: one compact log line per interval that a paired desktop reads back with
// `orca plugin logs <key> --environment <id> --json`.
//
// Compatibility: the version stays 1 for as long as fields are only added. A reader ignores keys
// it does not know, and every key added after the first release (`cg`; `mm` in 1.1; `nw`, `dk`,
// `gp`, `bt` and `pl` in 1.2; `wm` in 1.3; `fv` in 1.4; `gd` and `sp` after 1.6) is optional, so an older Fleet Monitor on
// either side keeps working.
// The process list travels in lines of its own (src/process-line.ts), which beacon readers skip.
import { clipText, COUNT_LIMITS, firstEntries, isPluginVersion, lastEntries } from './bounds.ts'
import { groupsFit } from './core-groups.ts'
import { gpuDevice } from './gpu-devices.ts'
import { isInterfaceName, MAX_VOLUMES, TEMP_MAX_C, TEMP_MIN_C, VOLUME_NAME_MAX } from './mac-system.ts'
import type { BatteryReading, BeaconRecord, CoreGroup, DiskReading, GpuDevice, GpuReading, LocalSample, MachineSpecs, MacMemory, MacSystem, NetReading, PressureLevel, TempReading, VolumeReading, WinMemory } from './model.ts'
import { machineSpecs } from './specs.ts'

export const BEACON_PREFIX = 'FLEETMON1 '
export const BEACON_VERSION = 1
/** Orca cuts a worker log line at 8192 characters without saying so; stay well under that. */
export const BEACON_MAX_CHARS = 4096
export const BEACON_INTERVAL_MS = 5_000
/** A beacon older than this many intervals is stale. */
export const BEACON_STALE_INTERVALS = 3
const TEXT_LIMIT = 96

type Wire = {
  v: number
  r: string
  q: number
  t: number
  iv: number
  h: string
  p: string
  a: string
  rl: string
  m: string
  n: number
  u: number
  c: number | null
  pc?: number[]
  /** Core groups over `pc`: [kind, start, count], kind `P` (performance) or `E` (efficiency). */
  cg?: [string, number, number][]
  mt: number
  mf: number
  l: [number, number, number]
  /** A Mac's memory as Activity Monitor counts it (1.1 and later). See WireMac. */
  mm?: WireMac
  /** Network, disk, GPU and battery (a Mac from 1.2, Linux and Windows from 1.3). See WireNet and
   *  the rest. */
  nw?: WireNet
  dk?: WireDisk
  gp?: WireGpu
  /** Each GPU on its own (after 1.6), a row as DEVICE_KEYS orders it. */
  gd?: (string | number | null)[][]
  /** What the machine is (after 1.6). See WireSpecs. */
  sp?: WireSpecs
  bt?: WireBattery
  /** CPU and GPU temperature (1.5). See WireTemp. */
  tp?: WireTemp
  /** A Windows computer's memory as Task Manager shows it (1.3). See WireWinMemory. */
  wm?: WireWinMemory
  /** 1 when this copy also writes process lines (publishing on; a Mac from 1.2, Linux and Windows
   *  from 1.3). 2 when it cannot list its processes at all (1.3: a Windows machine whose PowerShell
   *  cannot run the reader); an older reader takes that for "does not publish them", which is so. */
  pl?: 1 | 2
  /** The writer's Fleet Monitor version (1.4 and later), so a paired desktop can tell when the
   *  machines run different ones; empty when the writer could not read its own. Absent from a
   *  writer older than 1.4. */
  fv?: string
}

/** `nw`: the default interface and its bytes per second in (`r`) and out (`t`), absent on the
 *  first reading; `a`, how old in ms, only when carried over a failed read. */
type WireNet = { i: string; r?: number; t?: number; a?: number }
/** `dk`: the main volume's size (`s`) and used bytes (`u`), with their age (`sa`, ms); bytes per
 *  second read (`r`) and written (`w`) over every disk, with their age (`ia`, ms); and (1.4) every
 *  local volume (`v`): [name, size, used, 1 for the main one else 0], the main one first. */
type WireDisk = { s?: number; u?: number; sa?: number; r?: number; w?: number; ia?: number; v?: [string, number, number, 0 | 1][] }
/** `gp`: GPU utilisation % (`u`) and its age (`a`, ms). */
type WireGpu = { u: number; a?: number }
/** The columns of a `gd` row. Only ever added to at the end. */
const DEVICE_KEYS = ['index', 'name', 'percent', 'tempC', 'usedMiB', 'totalMiB', 'clockMHz', 'maxClockMHz', 'memClockMHz', 'powerW', 'powerLimitW', 'shared', 'driver'] as const satisfies readonly (keyof GpuDevice)[]
/** `sp`: operating system (`o`), model (`m`), physical cores (`c`), highest CPU clock in MHz (`x`). */
type WireSpecs = { o?: string; m?: string; c?: number; x?: number }
/** `tp`: CPU (`c`) and GPU (`g`) temperature in whole °C; `z` 1 when the CPU figure is an ACPI
 *  thermal zone, `o` 1 when the GPU is at rest with its sensors off; age in ms (`a`). */
type WireTemp = { c?: number; g?: number; z?: 1; o?: 1; a?: number }
/** `bt`: a battery (`b` 1) or none (`b` 0); its charge % (`p`); state `c` charging, `d`
 *  discharging, `f` charged, `n` not charging (`st`); power source `a` AC, `b` battery, `u` UPS
 *  (`ps`); minutes remaining (`m`); age in ms (`a`). */
type WireBattery = { b: 0 | 1; p?: number; st?: 'c' | 'd' | 'f' | 'n'; ps?: 'a' | 'b' | 'u'; m?: number; a?: number }

/** `wm`: bytes available (`a`), committed (`c`) of the commit limit (`cl`), cached (`k`), paged
 *  (`pp`) and non-paged pool (`np`); a figure that could not be read is left out; `ag`, how old in
 *  ms, only when carried over a failed read. */
type WireWinMemory = { a: number; c?: number; cl?: number; k?: number; pp?: number; np?: number; ag?: number }

const WIRE_STATE: Record<NonNullable<BatteryReading['state']>, NonNullable<WireBattery['st']>> = { charging: 'c', discharging: 'd', charged: 'f', 'not-charging': 'n' }
const WIRE_SOURCE: Record<NonNullable<BatteryReading['source']>, NonNullable<WireBattery['ps']>> = { ac: 'a', battery: 'b', ups: 'u' }

/** A key with a number, or nothing for null/undefined. */
function opt<K extends string>(key: K, value: number | null | undefined, round = true): { [P in K]?: number } {
  return (value === null || value === undefined || !Number.isFinite(value) ? {} : { [key]: round ? Math.round(value) : value }) as { [P in K]?: number }
}

/** The volumes for `dk.v`: at most MAX_VOLUMES, each named in at most VOLUME_NAME_MAX characters. */
function encodeVolumes(volumes: readonly VolumeReading[] | undefined): Pick<WireDisk, 'v'> {
  const v: [string, number, number, 0 | 1][] = []
  for (const vol of volumes ?? []) {
    if (v.length >= MAX_VOLUMES) break
    const name = clipText(vol.name, VOLUME_NAME_MAX)
    if (!name || !Number.isSafeInteger(vol.totalBytes) || !Number.isSafeInteger(vol.usedBytes)) continue
    v.push([name, vol.totalBytes, vol.usedBytes, vol.main ? 1 : 0])
  }
  return v.length > 0 ? { v } : {}
}

/** `dk.v` back to volumes: names as text, bounded; a row out of shape is left out. */
function decodeVolumes(raw: unknown): VolumeReading[] | null {
  const out: VolumeReading[] = []
  for (const row of firstEntries(raw, MAX_VOLUMES)) {
    if (!Array.isArray(row)) continue
    const name = str(row[0], VOLUME_NAME_MAX)
    const total = within(row[1], 1, MAX_VOLUME_BYTES)
    const used = total === null ? null : within(row[2], 0, total)
    if (!name || total === null || used === null) continue
    out.push({ name, totalBytes: total, usedBytes: used, ...(row[3] === 1 ? { main: true } : {}) })
  }
  return out.length > 0 ? out : null
}

function encodeSpecs(specs: MachineSpecs | null | undefined): Pick<Wire, 'sp'> {
  if (!specs) return {}
  return { sp: { ...(specs.os ? { o: specs.os } : {}), ...(specs.model ? { m: specs.model } : {}), ...opt('c', specs.physicalCores), ...opt('x', specs.maxMHz) } }
}

/** `gd` back to GPUs: every figure bounded; a row out of shape is left out. */
function decodeDevices(raw: unknown): GpuDevice[] {
  return firstEntries(raw, COUNT_LIMITS.gpus).flatMap((row) => {
    if (!Array.isArray(row)) return []
    return gpuDevice(Object.fromEntries(DEVICE_KEYS.map((key, i) => [key, row[i]]))) ?? []
  })
}

function encodeSystem(system: MacSystem | null | undefined): Pick<Wire, 'nw' | 'dk' | 'gp' | 'gd' | 'bt' | 'tp' | 'wm'> {
  if (!system) return {}
  const out: Pick<Wire, 'nw' | 'dk' | 'gp' | 'gd' | 'bt' | 'tp' | 'wm'> = {}
  const { net, disk, gpu, battery, temp, winMemory } = system
  if (net && isInterfaceName(net.iface)) out.nw = { i: net.iface, ...opt('r', net.rxBytesPerSec), ...opt('t', net.txBytesPerSec), ...opt('a', net.ageMs) }
  if (disk) {
    const dk: WireDisk = {
      ...opt('s', disk.totalBytes),
      ...opt('u', disk.usedBytes),
      ...opt('sa', disk.spaceAgeMs),
      ...opt('r', disk.readBytesPerSec),
      ...opt('w', disk.writeBytesPerSec),
      ...opt('ia', disk.ioAgeMs),
      ...encodeVolumes(disk.volumes)
    }
    if (Object.keys(dk).length > 0) out.dk = dk
  }
  if (gpu && Number.isFinite(gpu.percent)) out.gp = { u: Math.round(gpu.percent), ...opt('a', gpu.ageMs) }
  if (system.devices && system.devices.length > 0) {
    out.gd = system.devices.slice(0, COUNT_LIMITS.gpus).map((device) => DEVICE_KEYS.map((key) => (key === 'shared' ? Number(device.shared) : device[key])))
  }
  if (temp && (temp.cpuC !== null || temp.gpuC !== null || temp.gpuOff)) {
    out.tp = {
      ...opt('c', temp.cpuC),
      ...opt('g', temp.gpuC),
      ...(temp.cpuZone && temp.cpuC !== null ? { z: 1 as const } : {}),
      ...(temp.gpuOff && temp.gpuC === null ? { o: 1 as const } : {}),
      ...opt('a', temp.ageMs)
    }
  }
  if (battery) {
    out.bt = {
      b: battery.present ? 1 : 0,
      ...opt('p', battery.percent),
      ...(battery.state ? { st: WIRE_STATE[battery.state] } : {}),
      ...(battery.source ? { ps: WIRE_SOURCE[battery.source] } : {}),
      ...opt('m', battery.minutesRemaining),
      ...opt('a', battery.ageMs)
    }
  }
  if (winMemory && Number.isFinite(winMemory.available)) {
    out.wm = {
      a: Math.round(winMemory.available),
      ...opt('c', winMemory.committed),
      ...opt('cl', winMemory.commitLimit),
      ...opt('k', winMemory.cached),
      ...opt('pp', winMemory.pagedPool),
      ...opt('np', winMemory.nonPagedPool),
      ...opt('ag', winMemory.ageMs)
    }
  }
  return out
}

/** Bytes per second beyond this are nonsense (a terabyte a second). */
const MAX_RATE = 1e12
/** A volume larger than this is nonsense (an exbibyte). */
const MAX_VOLUME_BYTES = 2 ** 60

function record(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
}

/** An age in ms that is there: kept, bounded; one out of shape still says "carried", at the
 *  longest. Absent stays absent. */
function ageOf(value: unknown): number | undefined {
  if (value === undefined) return undefined
  const n = num(value)
  return n === null ? MAX_FIGURE_AGE_MS : Math.min(MAX_FIGURE_AGE_MS, Math.max(0, Math.round(n)))
}

const within = (value: unknown, min: number, max: number): number | null => {
  const n = num(value)
  return n === null || n < min || n > max ? null : n
}

/** The 1.2 keys from another machine's beacon: each part bounded, or null when out of shape. */
function decodeSystem(w: Record<string, unknown>): MacSystem | null {
  let net: NetReading | null = null
  const nw = record(w.nw)
  if (nw && isInterfaceName(nw.i)) {
    const age = ageOf(nw.a)
    net = { iface: nw.i, rxBytesPerSec: within(nw.r, 0, MAX_RATE), txBytesPerSec: within(nw.t, 0, MAX_RATE), ...(age === undefined ? {} : { ageMs: age }) }
  }
  let disk: DiskReading | null = null
  const dk = record(w.dk)
  if (dk) {
    const total = within(dk.s, 1, MAX_VOLUME_BYTES)
    const used = total === null ? null : within(dk.u, 0, total)
    const spaceAge = ageOf(dk.sa)
    const ioAge = ageOf(dk.ia)
    const read = within(dk.r, 0, MAX_RATE)
    const write = within(dk.w, 0, MAX_RATE)
    const volumes = decodeVolumes(dk.v)
    if (used !== null || read !== null || write !== null || volumes) {
      disk = {
        totalBytes: used === null ? null : total,
        usedBytes: used,
        ...(used !== null && spaceAge !== undefined ? { spaceAgeMs: spaceAge } : {}),
        readBytesPerSec: read,
        writeBytesPerSec: write,
        ...((read !== null || write !== null) && ioAge !== undefined ? { ioAgeMs: ioAge } : {}),
        ...(volumes ? { volumes } : {})
      }
    }
  }
  let gpu: GpuReading | null = null
  const gp = record(w.gp)
  const gpuPercent = gp ? within(gp.u, 0, 100) : null
  if (gp && gpuPercent !== null) {
    const age = ageOf(gp.a)
    gpu = { percent: gpuPercent, ...(age === undefined ? {} : { ageMs: age }) }
  }
  let battery: BatteryReading | null = null
  const bt = record(w.bt)
  if (bt && (bt.b === 0 || bt.b === 1)) {
    const age = ageOf(bt.a)
    const source = bt.ps === 'a' ? 'ac' : bt.ps === 'b' ? 'battery' : bt.ps === 'u' ? 'ups' : null
    const present = bt.b === 1
    const state = bt.st === 'c' ? 'charging' : bt.st === 'd' ? 'discharging' : bt.st === 'f' ? 'charged' : bt.st === 'n' ? 'not-charging' : null
    battery = {
      present,
      percent: present ? within(bt.p, 0, 100) : null,
      state: present ? state : null,
      source,
      minutesRemaining: present ? within(bt.m, 0, 100_000) : null,
      ...(age === undefined ? {} : { ageMs: age })
    }
  }
  let temp: TempReading | null = null
  const tp = record(w.tp)
  if (tp) {
    const cpuC = within(tp.c, TEMP_MIN_C, TEMP_MAX_C)
    const gpuC = within(tp.g, TEMP_MIN_C, TEMP_MAX_C)
    const gpuOff = gpuC === null && tp.o === 1
    if (cpuC !== null || gpuC !== null || gpuOff) {
      const age = ageOf(tp.a)
      temp = {
        cpuC: cpuC === null ? null : Math.round(cpuC),
        gpuC: gpuC === null ? null : Math.round(gpuC),
        ...(cpuC !== null && tp.z === 1 ? { cpuZone: true as const } : {}),
        ...(gpuOff ? { gpuOff: true as const } : {}),
        ...(age === undefined ? {} : { ageMs: age })
      }
    }
  }
  let winMemory: WinMemory | null = null
  const wm = record(w.wm)
  const available = wm ? within(wm.a, 0, MAX_MEMORY_BYTES) : null
  if (wm && available !== null) {
    const commitLimit = within(wm.cl, 0, MAX_MEMORY_BYTES)
    const committed = within(wm.c, 0, commitLimit ?? MAX_MEMORY_BYTES)
    const age = ageOf(wm.ag)
    winMemory = {
      available,
      committed,
      commitLimit,
      cached: within(wm.k, 0, MAX_MEMORY_BYTES),
      pagedPool: within(wm.pp, 0, MAX_MEMORY_BYTES),
      nonPagedPool: within(wm.np, 0, MAX_MEMORY_BYTES),
      ...(age === undefined ? {} : { ageMs: age })
    }
  }
  const devices = decodeDevices(w.gd)
  if (!(net || disk || gpu || battery || temp || winMemory || devices.length > 0)) return null
  return { net, disk, gpu, battery, ...(devices.length > 0 ? { devices } : {}), ...(temp ? { temp } : {}), ...(winMemory ? { winMemory } : {}) }
}

/** `mm`: bytes, except `ps` (page size), the page rates and `pl`. Only `t` and `u` are always
 *  there; a figure that could not be read is left out. */
type WireMac = {
  /** total, used, app, wired, compressed, cached */
  t: number
  u: number
  a: number
  w: number
  c: number
  k: number
  /** swap used, swap total */
  su?: number
  st?: number
  /** pressure level as the kernel numbers it: 1 normal, 2 warning, 4 critical */
  pl?: number
  /** percent of memory available */
  pa?: number
  ps: number
  /** swap-ins and swap-outs per second since the previous reading; sustained swap-outs */
  si?: number
  so?: number
  ss?: number
  /** Only on a reading carried over a failed read (1.1.0 after deb1d7c): how old, in ms, the
   *  `vm_stat` figures (`va`) and the kernel's (`ka`) are. Readers that do not know them ignore
   *  them. */
  va?: number
  ka?: number
}

const WIRE_PRESSURE: Record<PressureLevel, number> = { normal: 1, warning: 2, critical: 4 }

function encodeMac(m: MacMemory | null | undefined): WireMac | undefined {
  if (!m) return undefined
  const opt = <K extends string>(key: K, value: number | null): { [P in K]?: number } =>
    (value === null ? {} : { [key]: value }) as { [P in K]?: number }
  return {
    t: m.total,
    u: m.used,
    a: m.app,
    w: m.wired,
    c: m.compressed,
    k: m.cached,
    ...opt('su', m.swapUsed),
    ...opt('st', m.swapTotal),
    ...opt('pl', m.pressure === null ? null : WIRE_PRESSURE[m.pressure]),
    ...opt('pa', m.availablePercent),
    ps: m.pageSize,
    ...opt('si', m.swapInsPerSec),
    ...opt('so', m.swapOutsPerSec),
    ...opt('ss', m.sustainedSwapOutsPerSec),
    ...opt('va', m.ageMs === undefined ? null : Math.round(m.ageMs)),
    ...opt('ka', m.pressureAgeMs === undefined ? null : Math.round(m.pressureAgeMs))
  }
}

/** The longest age a carried figure may claim; Fleet Monitor carries none for longer than 5 min. */
const MAX_FIGURE_AGE_MS = 3_600_000

/** Page rates beyond this are nonsense, not readings. */
const MAX_PAGE_RATE = 1e9

/** `mm` from another machine's beacon: every figure bounded (bytes within its total, a known
 *  pressure level, a percentage, rates not below 0), or null when its core is missing. */
function decodeMac(raw: unknown): MacMemory | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const w = raw as Record<string, unknown>
  const total = num(w.t)
  const pageSize = num(w.ps)
  if (total === null || total < 2 ** 26 || total > MAX_MEMORY_BYTES || pageSize === null || pageSize < 1024 || pageSize > 1024 * 1024) return null
  const bytes = (value: unknown, max = total): number | null => {
    const n = num(value)
    return n === null || n < 0 ? null : Math.min(max, n)
  }
  const used = bytes(w.u)
  const app = bytes(w.a)
  const wired = bytes(w.w)
  const compressed = bytes(w.c)
  const cached = bytes(w.k)
  if (used === null || app === null || wired === null || compressed === null || cached === null) return null
  const swapTotal = bytes(w.st, MAX_MEMORY_BYTES)
  const swapUsed = swapTotal === null ? null : bytes(w.su, swapTotal)
  const level = num(w.pl)
  const available = num(w.pa)
  const rate = (value: unknown): number | null => {
    const n = num(value)
    return n === null || n < 0 ? null : Math.min(MAX_PAGE_RATE, n)
  }
  // An age that is there but out of shape still says "carried": it is kept, at the longest.
  const age = (value: unknown): { ms?: number } => {
    if (value === undefined) return {}
    const n = num(value)
    return { ms: n === null ? MAX_FIGURE_AGE_MS : Math.min(MAX_FIGURE_AGE_MS, Math.max(0, Math.round(n))) }
  }
  const vmAge = age(w.va).ms
  const kernelAge = age(w.ka).ms
  return {
    total,
    used,
    app,
    wired,
    compressed,
    cached,
    swapUsed,
    swapTotal: swapUsed === null ? null : swapTotal,
    pressure: level === 1 ? 'normal' : level === 2 ? 'warning' : level === 4 ? 'critical' : null,
    availablePercent: available === null || available < 0 || available > 100 ? null : available,
    pageSize: Math.round(pageSize),
    swapInsPerSec: rate(w.si),
    swapOutsPerSec: rate(w.so),
    sustainedSwapOutsPerSec: rate(w.ss),
    ...(vmAge === undefined ? {} : { ageMs: vmAge }),
    ...(kernelAge === undefined ? {} : { pressureAgeMs: kernelAge })
  }
}

const WIRE_KIND: Record<CoreGroup['kind'], string> = { performance: 'P', efficiency: 'E' }

/** Only the two literal wire kinds. A lookup in a plain object would also find `constructor`,
 *  `toString` and the rest of Object.prototype, and put a function into the model. */
function kindOfWire(value: unknown): CoreGroup['kind'] | null {
  if (value === 'P') return 'performance'
  if (value === 'E') return 'efficiency'
  return null
}

/** Bounds on what a beacon may claim. Every value Fleet Monitor itself writes is inside them. */
const MAX_CORES = 4_096
/** A 4096-character line holds at most about 2,000 per-core values ("0,0,..."). */
const MAX_PER_CORE = 2_048
const MAX_UPTIME_SEC = 100 * 365 * 86_400
const MAX_MEMORY_BYTES = 2 ** 52
const MAX_LOAD = 1_000_000
/** Freshness is judged in intervals, so a beacon cannot claim one long enough to stay fresh for
 *  hours. Fleet Monitor writes every 5 s. */
const MIN_INTERVAL_MS = 1_000
const MAX_INTERVAL_MS = 60_000

function encodeGroups(groups: readonly CoreGroup[] | null | undefined, cores: number): [string, number, number][] | undefined {
  if (!groups || !groupsFit(groups, cores)) return undefined
  return groups.map((g) => [WIRE_KIND[g.kind], g.start, g.count])
}

function decodeGroups(raw: unknown, cores: number): CoreGroup[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) return null
  const groups: CoreGroup[] = []
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 3) return null
    const kind = kindOfWire(entry[0])
    const start = entry[1]
    const count = entry[2]
    if (!kind || typeof start !== 'number' || typeof count !== 'number') return null
    groups.push({ kind, start, count })
  }
  return groupsFit(groups, cores) ? groups : null
}

const round1 = (value: number): number => Math.round(value * 10) / 10
const round2 = (value: number): number => Math.round(value * 100) / 100
const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max) : text)

/** One beacon line for `orca.log`, or null when even the trimmed form will not fit. `processes`
 *  says that this copy also writes process lines, or (`'unavailable'`) that it cannot list them. */
export function encodeBeacon(
  sample: LocalSample,
  meta: { run: string; seq: number; intervalMs: number; processes?: boolean | 'unavailable'; version?: string | null },
  maxChars = BEACON_MAX_CHARS
): string | null {
  const wire: Wire = {
    v: BEACON_VERSION,
    r: clip(meta.run, 16),
    q: meta.seq,
    t: sample.t,
    iv: meta.intervalMs,
    h: clip(sample.hostname, 255),
    p: clip(sample.platform, 32),
    a: clip(sample.arch, 32),
    rl: clip(sample.release, 64),
    m: clip(sample.cpuModel, 128),
    n: sample.cores,
    u: sample.uptimeSec,
    c: sample.cpu ? round1(sample.cpu.total) : null,
    ...(sample.cpu ? { pc: sample.cpu.perCore.map((value) => Math.round(value)) } : {}),
    ...(sample.cpu ? { cg: encodeGroups(sample.coreGroups, sample.cpu.perCore.length) } : {}),
    mt: sample.memory.total,
    mf: sample.memory.free,
    l: [round2(sample.load[0]), round2(sample.load[1]), round2(sample.load[2])],
    ...(sample.macMemory ? { mm: encodeMac(sample.macMemory) } : {}),
    ...encodeSystem(sample.system),
    ...encodeSpecs(sample.specs),
    ...(meta.processes === 'unavailable' ? { pl: 2 as const } : meta.processes ? { pl: 1 as const } : {}),
    // A writer that says nothing is older than 1.4; one that could not read its version says so
    // with an empty string, so it is not taken for an older one.
    ...('version' in meta ? { fv: isPluginVersion(meta.version) ? meta.version : '' } : {})
  }
  // Degrade in steps: each GPU on its own first (the busiest one's figure stays), then per-core
  // values (and the groups over them), then what the machine is, the network, disk,
  // GPU, battery, temperature and Windows memory figures, then long free-text fields. The Mac
  // memory figures (about 200 characters) stay in every step: they are what health and alerts are
  // judged on.
  const summed = { ...wire, gd: undefined }
  const bare = { ...summed, pc: undefined, cg: undefined }
  const plain = { ...bare, nw: undefined, dk: undefined, gp: undefined, bt: undefined, tp: undefined, wm: undefined, sp: undefined }
  const attempts: Wire[] = [wire, summed, bare, plain, { ...plain, h: clip(wire.h, TEXT_LIMIT), m: clip(wire.m, TEXT_LIMIT), rl: clip(wire.rl, 32) }]
  for (const attempt of attempts) {
    const line = BEACON_PREFIX + JSON.stringify(attempt)
    if (line.length <= maxChars) {
      return line
    }
  }
  return null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Text from another machine's beacon: bounded, with bidirectional controls neutralized. */
function str(value: unknown, max = 255): string | null {
  return typeof value === 'string' ? clipText(value, max) : null
}

/** A beacon from one log line, or null for anything that is not a whole, valid beacon. */
export function decodeBeacon(line: unknown, loggedAt: number | null = null): BeaconRecord | null {
  if (typeof line !== 'string' || !line.startsWith(BEACON_PREFIX) || line.length > 8192) {
    return null
  }
  let raw: unknown
  try {
    raw = JSON.parse(line.slice(BEACON_PREFIX.length))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const w = raw as Record<string, unknown>
  if (w.v !== BEACON_VERSION) {
    return null
  }
  const seq = num(w.q)
  const t = num(w.t)
  const iv = num(w.iv)
  const cores = num(w.n)
  const memTotal = num(w.mt)
  const memFree = num(w.mf)
  const run = str(w.r, 16)
  if (
    seq === null ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    t === null ||
    iv === null ||
    iv <= 0 ||
    cores === null ||
    cores < 1 ||
    memTotal === null ||
    memFree === null ||
    run === null
  ) {
    return null
  }
  const clamp = (value: number, max: number): number => Math.min(max, Math.max(0, value))
  const load = Array.isArray(w.l) ? w.l.slice(0, 3).map((value) => clamp(num(value) ?? 0, MAX_LOAD)) : []
  const cpu = w.c === null ? null : num(w.c)
  const perCore =
    Array.isArray(w.pc) && w.pc.length <= MAX_PER_CORE && w.pc.every((value) => num(value) !== null)
      ? (w.pc as number[]).map((value) => Math.min(100, Math.max(0, value)))
      : null
  const total = clamp(memTotal, MAX_MEMORY_BYTES)
  const system = decodeSystem(w)
  const sp = record(w.sp)
  const specs = sp ? machineSpecs({ os: sp.o, model: sp.m, physicalCores: sp.c, maxMHz: sp.x }) : null
  return {
    run,
    seq,
    t,
    intervalMs: Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, iv)),
    hostname: str(w.h) ?? '',
    platform: str(w.p, 32) ?? '',
    arch: str(w.a, 32) ?? '',
    release: str(w.rl, 64) ?? '',
    cpuModel: str(w.m, 128) ?? '',
    cores: Math.min(MAX_CORES, Math.round(cores)),
    uptimeSec: Math.round(clamp(num(w.u) ?? 0, MAX_UPTIME_SEC)),
    cpu: cpu === null ? null : Math.min(100, Math.max(0, cpu)),
    perCore,
    memTotal: total,
    memFree: Math.min(total, Math.max(0, memFree)),
    load: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
    coreGroups: perCore ? decodeGroups(w.cg, perCore.length) : null,
    macMemory: decodeMac(w.mm),
    // Only where a 1.2 beacon has them, so an older one decodes exactly as it always did.
    ...(system ? { system } : {}),
    ...(specs ? { specs } : {}),
    ...(w.pl === 1 ? { publishesProcesses: true } : w.pl === 2 ? { cannotListProcesses: true } : {}),
    // Any fv at all comes from a writer of 1.4 or later: one that is not a version is not known.
    ...(isPluginVersion(w.fv) ? { version: w.fv } : w.fv !== undefined ? { versionUnknown: true as const } : {}),
    loggedAt: loggedAt ?? t
  }
}

export type BeaconLog = {
  /** Every beacon, oldest first by the remote's log time, then by sequence. */
  records: BeaconRecord[]
  /** The newest beacon: the highest sequence of the run that wrote the last beacon line. */
  latest: BeaconRecord | null
}

/**
 * The beacons in a `plugin logs` answer. Orca appends a plugin's log lines in order and returns
 * them as they are, so the last beacon line is the newest whatever the remote's clock says; within
 * its run the sequence decides. A remote clock set back therefore never makes an older beacon
 * look like the newest, as sorting by the remote's own times would.
 */
export function readBeaconLog(lines: readonly unknown[]): BeaconLog {
  const inLogOrder: BeaconRecord[] = []
  for (const entry of lastEntries(lines, COUNT_LIMITS.logLines)) {
    if (!entry || typeof entry !== 'object') {
      continue
    }
    const { line, ts } = entry as { line?: unknown; ts?: unknown }
    const record = decodeBeacon(line, num(ts))
    if (record) {
      inLogOrder.push(record)
    }
  }
  let latest = inLogOrder[inLogOrder.length - 1] ?? null
  for (const record of inLogOrder) {
    if (latest && record.run === latest.run && record.seq > latest.seq) latest = record
  }
  const records = [...inLogOrder].sort((a, b) => a.loggedAt - b.loggedAt || a.t - b.t || a.seq - b.seq)
  return { records, latest }
}

/** Every beacon in a `plugin logs` answer, oldest first. Lines from older worker runs are kept;
 *  ordering is by the remote's log time, then by sequence. */
export function readBeacons(lines: readonly unknown[]): BeaconRecord[] {
  return readBeaconLog(lines).records
}

export type BeaconTracker = {
  run: string | null
  seq: number | null
  /** Local clock, when the newest beacon last moved forward. */
  advancedAt: number | null
}

export type BeaconAssessment = {
  fresh: boolean
  ageMs: number | null
  restarted: boolean
  advanced: boolean
  /** The remote's clock says the beacon is older than the limit. */
  clockStale: boolean
  tracker: BeaconTracker
}

/**
 * Is the newest beacon current? Judged on the remote's own clock when `remoteNow` is known (from
 * the remote's diagnostics `collectedAt`), and otherwise by whether its sequence keeps moving on
 * the local clock. Either test failing makes it stale.
 *
 * The limit is `staleIntervals` beacon intervals, plus `allowanceMs`: how long the reader has, by
 * its own schedule, not asked for a newer beacon since it last read one (0 when judging a read
 * just made). A new run id, or a sequence lower than the last one seen, is a restart.
 */
export function assessBeacon(
  latest: BeaconRecord | null,
  tracker: BeaconTracker,
  context: { localNow: number; remoteNow: number | null; staleIntervals?: number; allowanceMs?: number }
): BeaconAssessment {
  if (!latest) {
    return { fresh: false, ageMs: null, restarted: false, advanced: false, clockStale: false, tracker }
  }
  const allowance = Number.isFinite(context.allowanceMs) ? Math.max(0, context.allowanceMs ?? 0) : 0
  const limit = Math.max(latest.intervalMs, 1_000) * (context.staleIntervals ?? BEACON_STALE_INTERVALS) + allowance
  const restarted =
    tracker.run !== null && (tracker.run !== latest.run || (tracker.seq !== null && latest.seq < tracker.seq))
  const advanced = restarted || tracker.seq === null || latest.seq > tracker.seq
  const next: BeaconTracker = advanced
    ? { run: latest.run, seq: latest.seq, advancedAt: context.localNow }
    : tracker
  const ageMs = context.remoteNow === null ? null : Math.max(0, context.remoteNow - latest.t)
  const stalledFor = next.advancedAt === null ? 0 : context.localNow - next.advancedAt
  const freshByClock = ageMs === null ? true : ageMs <= limit
  // The first sighting cannot show movement; let the remote clock decide it.
  const freshByMovement = stalledFor <= limit
  const firstSighting = tracker.seq === null
  const fresh = ageMs === null && firstSighting ? false : freshByClock && freshByMovement
  return { fresh, ageMs, restarted, advanced, clockStale: !freshByClock, tracker: next }
}

export function emptyTracker(): BeaconTracker {
  return { run: null, seq: null, advancedAt: null }
}
