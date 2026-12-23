// A Linux computer's network, disk, GPU, battery and temperatures, from files the kernel serves,
// read without privileges and without a shell:
//
//   network   /proc/net/dev every reading (5 s), for the interface the default route goes out of
//             (/proc/net/route, or /proc/net/ipv6_route where there is no IPv4 default; about
//             once a minute): bytes in and out per second from the interface's cumulative
//             64-bit counters
//   disk      `statfs` of `/` about once a minute (no file read): the volume's size, and used =
//             size − available, as `df` counts available; /proc/diskstats about every 20 s:
//             bytes read and written per second, summed over every whole physical disk (the
//             devices listed in /sys/block, less those that only pass traffic on to another:
//             loop, device mapper, md and the like, so traffic through LVM, LUKS or RAID is
//             counted once)
//   GPU       about every 30 s, each GPU's utilisation, memory, temperature, clocks and power:
//             `nvidia-smi`, only where NVIDIA's driver is loaded, and `amd-smi`
//             (src/amd-smi.ts), only where AMD's is; where there is no `amd-smi`, just the
//             utilisation, from the AMD driver's /sys/class/drm/card<N>/device/gpu_busy_percent.
//             The GPU figure is the busiest of them. Intel's driver gives no figure without
//             privileges, so there is none for it. A GPU the kernel has put to sleep (a laptop's
//             second one) is not asked: asking would wake it.
//   battery   /sys/class/power_supply about once a minute: power source, charge, state, and
//             time remaining worked out from the battery's own energy and power figures
//   temp      /sys/class/hwmon about every 30 s: the CPU's sensor (`coretemp`'s package,
//             `k10temp`'s or `zenpower`'s die, a SoC's CPU zones), else the CPU's thermal zone
//             in /sys/class/thermal; the GPU's (`amdgpu`'s edge, `nouveau`, `i915`, `xe`, a
//             SoC's GPU zone) and `nvidia-smi`'s `temperature.gpu`, asked in the run that reads
//             its utilisation. A GPU that is asleep is not asked, as above
//
// What is read less often than every reading is carried until the next read, with its age; a
// read that fails carries the last value for a while longer, then the value is dropped. Every
// file is parsed defensively: a figure out of shape is left out, never guessed.
//
// Cost: file reads only. Each is a small text the kernel writes on the spot (nothing waits for a
// disk), read to its end and refused past 1 MiB. A reading is one read of /proc/net/dev; the
// other parts are a handful of reads each on their cadence. The child processes are
// `nvidia-smi` and `amd-smi`, each with a timeout, and only on a computer that has the driver. In a Linux
// virtual machine on an Apple M1 Max (kernel 7.0, Node 24) a reading took about 1 ms of CPU, and
// about 4 ms when every part was due; no GPU or battery was there to be read.
import { open, readdir, type FileHandle } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { AmdSmi } from './amd-smi.ts'
import { highest, NVIDIA_SMI_ARGS, NVIDIA_SMI_MAX_BYTES, NvidiaQuery, parseNvidiaDevices } from './gpu-devices.ts'
import { createRunBounded, type ExecFile } from './mac-memory.ts'
import {
  diskSpaceOf,
  due,
  heldTemp,
  heldVolumes,
  interfaceLabel,
  MAX_VOLUMES,
  plausibleTemp,
  readVolumes,
  realStatfs,
  realStatfsAsync,
  SYSTEM_CADENCE,
  SYSTEM_MAX_AGE,
  systemSnapshot,
  type Held,
  type StatFs,
  type StatFsAsync,
  type VolumePlace,
  VOLUME_DEADLINE_MS,
  VOLUME_READS_MAX
} from './mac-system.ts'
import type { BatteryReading, GpuDevice, MacSystem, NetReading, TempReading, VolumeReading } from './model.ts'

export { NVIDIA_SMI_ARGS, NVIDIA_SMI_MAX_BYTES }

export const PROC_NET_ROUTE_PATH = '/proc/net/route'
export const PROC_NET_IPV6_ROUTE_PATH = '/proc/net/ipv6_route'
export const PROC_NET_DEV_PATH = '/proc/net/dev'
export const PROC_DISKSTATS_PATH = '/proc/diskstats'
export const PROC_MOUNTS_PATH = '/proc/self/mounts'
/** The same list with each mount's root within its filesystem; /proc/self/mounts where it is missing. */
export const PROC_MOUNTINFO_PATH = '/proc/self/mountinfo'
export const SYS_BLOCK_PATH = '/sys/block'
export const SYS_DRM_PATH = '/sys/class/drm'
export const SYS_PCI_DEVICES_PATH = '/sys/bus/pci/devices'
export const SYS_POWER_SUPPLY_PATH = '/sys/class/power_supply'
export const SYS_HWMON_PATH = '/sys/class/hwmon'
export const SYS_THERMAL_PATH = '/sys/class/thermal'
/** The devices AMD's driver runs, by PCI address. */
export const AMDGPU_DRIVER_PATH = '/sys/bus/pci/drivers/amdgpu'
export const NVIDIA_VERSION_PATH = '/proc/driver/nvidia/version'
export const NVIDIA_GPUS_PATH = '/proc/driver/nvidia/gpus'
export const NVIDIA_SMI_PATH = '/usr/bin/nvidia-smi'
/** Where OpenZFS installs `zfs`, for each pool's size and use (`zfs list`). */
export const ZFS_PATHS = ['/usr/sbin/zfs', '/sbin/zfs', '/usr/local/sbin/zfs'] as const
const ZFS_MAX_BYTES = 16 * 1024
/** A ZFS pool's name: a letter, then letters, digits, spaces and _ - . : (never an option to zfs). */
const ZFS_POOL = /^[A-Za-z][A-Za-z0-9_.: -]{0,254}$/
/** The main volume: `/`, except where `/` is a small read-only image (Fedora Atomic and CoreOS
 *  mount a composefs of a few MB there, always full) and the real disk is under `/sysroot` and
 *  `/var`. The first of these with at least SPACE_MIN_BYTES is taken, else the first readable. */
export const LINUX_SPACE_PATHS = ['/', '/sysroot', '/var'] as const
export const SPACE_MIN_BYTES = 2 ** 30
/** A refresh still running after this long is no longer waited for (a read of a driver's file
 *  can hang in the kernel). The part that hung is not read again until that read returns. */
export const REFRESH_DEADLINE_MS = 5_000
/** `nvidia-smi` wakes the driver first on a server without persistence mode, which takes seconds. */
const TIMEOUT_MS = 5_000
/** This reader's own bounded runner, apart from the memory reads' (src/mac-memory.ts). */
export const linuxSystemRunBounded: ExecFile = createRunBounded()
/** The most a file read here may hold. The kernel's own are a few KB; /etc/passwd
 *  (src/linux-processes.ts) is the only one a person writes. */
export const MAX_FILE_BYTES = 1024 * 1024
const MAX_DISKS = 256
const MAX_GPUS = 16
const MAX_SUPPLIES = 32
/** The most hwmon chips and thermal zones looked at, and temperature inputs read per chip. */
const MAX_HWMON = 128
const MAX_HWMON_INPUTS = 16

// --- reading files ---------------------------------------------------------------------------

export type ReadFile = (path: string) => Promise<string | null>
export type ReadDir = (path: string) => Promise<string[] | null>

/** Small enough to come out of Node's buffer pool: nearly every file read here fits in it. */
const FIRST_CHUNK_BYTES = 2_048
const NEXT_CHUNK_BYTES = 64 * 1024

/**
 * A file's bytes, read to its end, or null when it cannot be read or holds more than `maxBytes`.
 * It is read until a read gives nothing, because the kernel's files report no size and may hand
 * over a part at a time; no more than `maxBytes` and one chunk is ever held. Never throws.
 */
export async function readBytesBounded(path: string, maxBytes = MAX_FILE_BYTES): Promise<Buffer | null> {
  let handle: FileHandle | null = null
  try {
    handle = await open(path, 'r')
    const full: Buffer[] = []
    let chunk = Buffer.allocUnsafe(FIRST_CHUNK_BYTES)
    let used = 0
    let total = 0
    for (;;) {
      if (used === chunk.length) {
        full.push(chunk)
        chunk = Buffer.allocUnsafe(NEXT_CHUNK_BYTES)
        used = 0
      }
      const { bytesRead } = await handle.read(chunk, used, chunk.length - used, null)
      if (bytesRead === 0) break
      used += bytesRead
      total += bytesRead
      if (total > maxBytes) return null
    }
    full.push(chunk.subarray(0, used))
    return Buffer.concat(full, total)
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => undefined)
  }
}

/** A file's text (UTF-8), or null: readBytesBounded. */
export async function readTextBounded(path: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
  const bytes = await readBytesBounded(path, maxBytes)
  return bytes ? bytes.toString('utf8') : null
}

/** The names in a directory, or null when it cannot be listed. Never throws. */
export async function listDir(path: string): Promise<string[] | null> {
  try {
    return await readdir(path)
  } catch {
    return null
  }
}


// --- network ---------------------------------------------------------------------------------

const DIGITS = /^\d{1,20}$/
/** Route flags, as <linux/route.h> names them: the route is usable; it rejects what it matches. */
const RTF_UP = 0x0001
const RTF_REJECT = 0x0200

/** A name the kernel accepts for a network interface: 15 bytes at most, no space, `/` or `:`,
 *  and not `.` or `..`. Wider than what a beacon carries (interfaceLabel makes it fit). */
export function isLinuxInterfaceName(name: unknown): name is string {
  // `*` is what the route table prints for a route with no device (a blackhole or throw route).
  return typeof name === 'string' && /^[^\s/:\u0000-\u001f\u007f]{1,15}$/.test(name) && name !== '.' && name !== '..' && name !== '*'
}

/**
 * The interface of the IPv4 default route in /proc/net/route: the row whose Destination and Mask
 * are both 00000000, is up, and has the lowest Metric (the one the kernel uses; the first of
 * equals). The columns are Iface, Destination, Gateway, Flags, RefCnt, Use, Metric, Mask, MTU,
 * Window and IRTT; addresses and flags are hexadecimal, the metric decimal. Only the main routing
 * table is listed here, so a VPN that routes by policy rule still shows the interface it runs over.
 */
export function parseProcNetRoute(text: unknown): string | null {
  if (typeof text !== 'string' || text.length > MAX_FILE_BYTES) return null
  let best: { name: string; metric: number } | null = null
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length < 8 || f[1] !== '00000000' || f[7] !== '00000000') continue
    if (!/^[0-9A-Fa-f]{1,8}$/.test(f[3]!) || !/^\d{1,10}$/.test(f[6]!)) continue
    const flags = Number.parseInt(f[3]!, 16)
    const name = f[0]
    // A route that rejects everything has no interface (`*`), and is not a way out.
    if ((flags & RTF_UP) === 0 || (flags & RTF_REJECT) !== 0 || !isLinuxInterfaceName(name)) continue
    const metric = Number(f[6])
    if (!best || metric < best.metric) best = { name, metric }
  }
  return best?.name ?? null
}

/**
 * The interface of the IPv6 default route in /proc/net/ipv6_route, for a computer with no IPv4
 * one. Each row is the destination and its prefix length, the source and its prefix length, the
 * next hop, the metric, a reference count, a use count, the flags and the device, all but the
 * device in hexadecimal. The default is the all-zero destination with prefix length 00; the
 * kernel also keeps one on `lo` that rejects everything, which is not a way out.
 */
export function parseProcNetIpv6Route(text: unknown): string | null {
  if (typeof text !== 'string' || text.length > MAX_FILE_BYTES) return null
  let best: { name: string; metric: number } | null = null
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length !== 10 || !/^0{32}$/.test(f[0]!) || f[1] !== '00') continue
    if (!/^[0-9a-f]{8}$/i.test(f[5]!) || !/^[0-9a-f]{8}$/i.test(f[8]!)) continue
    const flags = Number.parseInt(f[8]!, 16)
    const name = f[9]
    if ((flags & RTF_UP) === 0 || (flags & RTF_REJECT) !== 0 || name === 'lo' || !isLinuxInterfaceName(name)) continue
    const metric = Number.parseInt(f[5]!, 16)
    if (!best || metric < best.metric) best = { name, metric }
  }
  return best?.name ?? null
}

/**
 * Cumulative bytes in and out of `iface` from /proc/net/dev: its row is `iface:` and sixteen
 * numbers, eight received then eight sent, bytes first in each. Old kernels leave no space after
 * the colon when a count is wide, so the row is cut at the colon, not at a space.
 */
export function parseProcNetDev(text: unknown, iface: string): { rx: number; tx: number } | null {
  if (typeof text !== 'string' || text.length > MAX_FILE_BYTES) return null
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':')
    if (colon === -1 || line.slice(0, colon).trim() !== iface) continue
    const fields = line.slice(colon + 1).trim().split(/\s+/)
    const rx = fields[0]
    const tx = fields[8]
    if (rx === undefined || tx === undefined || !DIGITS.test(rx) || !DIGITS.test(tx)) return null
    const rxN = Number(rx)
    const txN = Number(tx)
    return Number.isSafeInteger(rxN) && Number.isSafeInteger(txN) ? { rx: rxN, tx: txN } : null
  }
  return null
}

// --- disk traffic ----------------------------------------------------------------------------

/** /proc/diskstats counts sectors of 512 bytes, whatever the disk's own sector size. */
const SECTOR_BYTES = 512
/**
 * Block devices that are not a physical disk of their own. Loop devices, device mapper (LVM,
 * LUKS), md (RAID), bcache, DRBD and ZFS volumes pass their traffic on to the disks under them,
 * and one path of a multipath NVMe disk (nvme0c0n1) repeats its disk's (nvme0n1): counting them
 * would count that traffic twice. RAM disks and compressed swap in RAM touch no disk; optical
 * and floppy drives are not what anyone means by disk traffic.
 */
const NOT_A_DISK = /^(?:loop|ram|zram|dm-|md|md_d|sr|fd|zd|bcache|drbd)\d|^nvme\d+c\d+n\d+$/

/** The whole physical disks in a listing of /sys/block, by the name /proc/diskstats gives them.
 *  Partitions are not listed there at all (they sit inside their disk's directory). */
export function physicalDisks(entries: unknown): Set<string> {
  const disks = new Set<string>()
  if (!Array.isArray(entries)) return disks
  for (const entry of entries) {
    if (disks.size >= MAX_DISKS) break
    if (typeof entry !== 'string' || !/^[A-Za-z][A-Za-z0-9!._-]{0,31}$/.test(entry) || NOT_A_DISK.test(entry)) continue
    // /sys/block writes the `/` of a name such as cciss/c0d0 as `!`.
    disks.add(entry.replace(/!/g, '/'))
  }
  return disks
}

/**
 * Cumulative bytes read and written by each of `disks`, from /proc/diskstats. A row is the
 * device's major and minor numbers, its name, then at least eleven figures (every kernel since
 * 2.6; later ones add more at the end): sectors read is the 3rd of them, sectors written the 7th.
 * A row out of shape is left out.
 */
export function parseDiskstats(text: unknown, disks: ReadonlySet<string>): Map<string, { read: number; write: number }> | null {
  if (typeof text !== 'string' || text.length > MAX_FILE_BYTES) return null
  const out = new Map<string, { read: number; write: number }>()
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/)
    const name = f[2]
    if (f.length < 14 || name === undefined || !disks.has(name) || out.has(name)) continue
    const read = f[5]!
    const write = f[9]!
    if (!DIGITS.test(read) || !DIGITS.test(write)) continue
    const r = Number(read) * SECTOR_BYTES
    const w = Number(write) * SECTOR_BYTES
    if (Number.isSafeInteger(r) && Number.isSafeInteger(w)) out.set(name, { read: r, write: w })
  }
  return out
}

// --- GPU -------------------------------------------------------------------------------------

/** A DRM card's `device/gpu_busy_percent`: one whole number, 0 to 100. */
export function parseGpuBusyPercent(text: unknown): number | null {
  if (typeof text !== 'string' || text.length > 16 || !/^\d{1,3}\s*$/.test(text)) return null
  const value = Number(text)
  return value <= 100 ? value : null
}

/** Column `column` (0 the utilisation, 1 the temperature) of each line of `nvidia-smi`'s answer to
 *  NVIDIA_SMI_ARGS or NVIDIA_SMI_BASIC_ARGS, one line a GPU: `<percent>, <°C>`, then the rest, an
 *  index and a name at least. Each column is read on its own: a GPU that does not report one prints `[N/A]` or
 *  `[Not Supported]` there, which leaves the other as it is. */
function nvidiaSmiColumn(text: unknown, column: 0 | 1): number[] {
  if (typeof text !== 'string' || text.length > NVIDIA_SMI_MAX_BYTES) return []
  const out: number[] = []
  for (const line of text.split('\n').slice(0, MAX_GPUS)) {
    const cells = line.split(',')
    if (cells.length === 3) continue
    const cell = cells[column]?.trim()
    if (cell && /^\d{1,3}$/.test(cell)) out.push(Number(cell))
  }
  return out
}

/** The busiest GPU in nvidia-smi's answer (nvidiaSmiColumn). */
export function parseNvidiaSmi(text: unknown): number | null {
  const values = nvidiaSmiColumn(text, 0).filter((v) => v <= 100)
  return values.length > 0 ? Math.max(...values) : null
}

/** The hottest GPU in nvidia-smi's answer (nvidiaSmiColumn), in °C. */
export function parseNvidiaSmiTemp(text: unknown): number | null {
  const values = nvidiaSmiColumn(text, 1).flatMap((v) => plausibleTemp(v) ?? [])
  return values.length > 0 ? Math.max(...values) : null
}

// --- temperature -----------------------------------------------------------------------------

/** One hwmon chip as read: its driver's `name`, and each temperature input's label (null when it
 *  has none) and value in millidegrees. */
export type HwmonChip = { name: string; inputs: { label: string | null; milli: string | null }[] }

/** A SoC's thermal zone (device tree names, as `cpu-thermal` on a Raspberry Pi or Allwinner, and
 *  `soc-thermal`, `bigcore0-thermal`, `littlecore-thermal` on a Rockchip RK3588), and the hwmon
 *  chip the kernel makes of it, named the same with `_` for `-`. */
const SOC_CPU_ZONE = /^(?:cpu\d{0,2}|soc|bigcore\d|littlecore)[-_]thermal$/
const SOC_GPU_ZONE = /^gpu\d?[-_]thermal$/
/** Chips whose temperatures are the CPU's: Intel's package and cores, AMD's die, a SoC's. */
const CPU_CHIPS = new Set(['coretemp', 'k10temp', 'zenpower'])
/** Chips whose temperatures are a GPU's. NVIDIA's own driver has none: `nvidia-smi` gives it. */
export const GPU_CHIPS = new Set(['amdgpu', 'radeon', 'nouveau', 'i915', 'xe'])
const isCpuChip = (name: string) => CPU_CHIPS.has(name) || SOC_CPU_ZONE.test(name)
const isGpuChip = (name: string) => GPU_CHIPS.has(name) || SOC_GPU_ZONE.test(name)

/** A `temp<N>_input` file's millidegrees, as °C, or null. */
export function parseMilliC(text: unknown): number | null {
  if (typeof text !== 'string' || text.length > 16 || !/^-?\d{1,7}\s*$/.test(text)) return null
  return plausibleTemp(Number(text) / 1000)
}

/** The hottest of `inputs`, or of those whose label `pick` accepts; null when none reads. */
function hottest(inputs: HwmonChip['inputs'], pick?: (label: string) => boolean): number | null {
  let best: number | null = null
  for (const i of inputs) {
    if (pick && (i.label === null || !pick(i.label.trim()))) continue
    const c = parseMilliC(i.milli)
    if (c !== null) best = best === null ? c : Math.max(best, c)
  }
  return best
}

/**
 * The CPU's and the GPU's temperature from the hwmon chips: `coretemp`'s "Package id N" (else its
 * cores), `k10temp`'s or `zenpower`'s "Tdie" (else "Tctl"), a SoC's sensor; `amdgpu`'s "edge"
 * (the figure AMD's own tools show), and the other GPU drivers' hottest. The hottest chip of each
 * kind when there are several (two sockets, two GPUs).
 */
export function hwmonTemps(chips: readonly HwmonChip[]): { cpuC: number | null; gpuC: number | null } {
  let cpu: number | null = null
  let gpu: number | null = null
  const max = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b))
  for (const chip of chips) {
    const name = chip.name.trim()
    if (isCpuChip(name)) {
      const c =
        name === 'coretemp'
          ? hottest(chip.inputs, (l) => /^Package id \d+$/.test(l))
          : name === 'k10temp' || name === 'zenpower'
            ? (hottest(chip.inputs, (l) => l === 'Tdie') ?? hottest(chip.inputs, (l) => l === 'Tctl'))
            : null
      cpu = max(cpu, c ?? hottest(chip.inputs))
    } else if (isGpuChip(name)) {
      gpu = max(gpu, (name === 'amdgpu' ? hottest(chip.inputs, (l) => l === 'edge') : null) ?? hottest(chip.inputs))
    }
  }
  return { cpuC: cpu, gpuC: gpu }
}

/** Whether a thermal zone's `type` is the CPU's: Intel's package (`x86_pkg_temp`) or a SoC's. */
export function isCpuZone(type: unknown): boolean {
  if (typeof type !== 'string') return false
  const name = type.trim()
  return name === 'x86_pkg_temp' || SOC_CPU_ZONE.test(name)
}

/** A device's `power/runtime_status` when the kernel has put it to sleep, or is doing so. */
export function isRuntimeSuspended(text: unknown): boolean {
  return typeof text === 'string' && /^suspend(?:ed|ing)\s*$/.test(text)
}

/** A PCI address as /proc/driver/nvidia/gpus names each GPU: `0000:01:00.0`. */
function isPciAddress(name: string): boolean {
  return /^[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/i.test(name)
}

// --- battery ---------------------------------------------------------------------------------

/** One entry of /sys/class/power_supply: the text of the attribute files read from it, by file
 *  name. A file that is not there, or was not read, is null or absent. */
export type PowerSupply = Readonly<Record<string, string | null | undefined>>

/** What is read of a battery that powers the computer. */
const BATTERY_FILES = ['present', 'status', 'capacity', 'energy_now', 'energy_full', 'power_now', 'charge_now', 'charge_full', 'current_now'] as const

const STATE_OF: Record<string, BatteryReading['state']> = {
  charging: 'charging',
  discharging: 'discharging',
  full: 'charged',
  'not charging': 'not-charging'
}
/** Supply types that bring power in from outside: the charger socket, a USB port in any of its
 *  roles, a charging pad. */
const EXTERNAL_POWER = /^(?:Mains|USB(?:_[A-Z_]{1,8})?|BrickID|Wireless)$/
/** A time remaining of 100 hours or more is no estimate (a power figure near zero). */
const MAX_MINUTES = 100 * 60

function attribute(supply: PowerSupply, file: string): string | null {
  const value = Object.hasOwn(supply, file) ? supply[file] : null
  return typeof value === 'string' && value.length <= 64 ? value.trim() : null
}

/** A figure from an attribute file, summed over every battery, or null when any battery lacks
 *  it. Some drivers sign the current and power drawn while discharging; with `signed`, a sign is
 *  taken and dropped, since only the size is wanted. */
function sumOf(batteries: readonly PowerSupply[], file: string, signed = false): number | null {
  let total = 0
  for (const battery of batteries) {
    const text = attribute(battery, file)
    if (text === null || !(signed ? /^-?\d{1,15}$/ : /^\d{1,15}$/).test(text)) return null
    total += Math.abs(Number(text))
  }
  return total
}

function stateOf(battery: PowerSupply): BatteryReading['state'] {
  const status = (attribute(battery, 'status') ?? '').toLowerCase()
  return Object.hasOwn(STATE_OF, status) ? STATE_OF[status]! : null
}

/** One battery's own `capacity`; several batteries' charge as one, by what they hold of what
 *  they can hold (energy where every battery gives it, else charge). */
function percentOf(batteries: readonly PowerSupply[]): number | null {
  const capacity = batteries.length === 1 ? attribute(batteries[0]!, 'capacity') : null
  if (capacity !== null) return /^\d{1,3}$/.test(capacity) && Number(capacity) <= 100 ? Number(capacity) : null
  for (const unit of ['energy', 'charge'] as const) {
    const now = sumOf(batteries, `${unit}_now`)
    const full = sumOf(batteries, `${unit}_full`)
    if (now === null || full === null) continue
    // A battery a little over its last full charge is full; far over it, the figures are wrong.
    return full > 0 && now <= full * 1.05 ? Math.min(100, Math.round((now / full) * 100)) : null
  }
  return null
}

/** Minutes until empty (discharging) or full (charging): what is left to go, over the rate it is
 *  going at. Energy in µWh over power in µW, or charge in µAh over current in µA, is hours. */
function minutesOf(batteries: readonly PowerSupply[], state: BatteryReading['state']): number | null {
  if (state !== 'charging' && state !== 'discharging') return null
  for (const [unit, rateFile] of [['energy', 'power_now'], ['charge', 'current_now']] as const) {
    const now = sumOf(batteries, `${unit}_now`)
    const rate = sumOf(batteries, rateFile, true)
    const full = state === 'charging' ? sumOf(batteries, `${unit}_full`) : 0
    if (now === null || rate === null || full === null) continue
    const left = state === 'charging' ? full - now : now
    if (!(rate > 0) || !(left > 0)) return null
    const minutes = Math.round((left / rate) * 60)
    return minutes >= 1 && minutes < MAX_MINUTES ? minutes : null
  }
  return null
}

/**
 * The power source and the internal battery, from the entries of /sys/class/power_supply. A
 * supply of type `Battery` is the computer's own unless its `scope` is `Device` (a mouse's, a
 * keyboard's, a headset's) or its bay is empty (`present` 0). A laptop with two batteries is
 * given as one. On external power when a charger socket, USB port or charging pad says it is
 * `online`; on battery when a battery is discharging and none does; otherwise not known.
 */
export function parsePowerSupplies(supplies: readonly PowerSupply[]): BatteryReading {
  const batteries: PowerSupply[] = []
  let external = false
  for (const supply of supplies) {
    const type = attribute(supply, 'type')
    if (type === 'Battery') {
      if (attribute(supply, 'scope') !== 'Device' && attribute(supply, 'present') !== '0') batteries.push(supply)
    } else if (type !== null && EXTERNAL_POWER.test(type)) {
      // 1 is a fixed supply, 2 one whose voltage is negotiated (USB Power Delivery).
      const online = attribute(supply, 'online')
      if (online === '1' || online === '2') external = true
    }
  }
  const states = batteries.map(stateOf)
  const discharging = states.includes('discharging')
  const source: BatteryReading['source'] = external ? 'ac' : discharging ? 'battery' : null
  if (batteries.length === 0) return { present: false, percent: null, state: null, source, minutesRemaining: null }
  const state: BatteryReading['state'] = discharging
    ? 'discharging'
    : states.includes('charging')
      ? 'charging'
      : states.every((s) => s === 'charged')
        ? 'charged'
        : states.includes('not-charging')
          ? 'not-charging'
          : null
  return { present: true, percent: percentOf(batteries), state, source, minutesRemaining: minutesOf(batteries, state) }
}

/** A name that is one path segment, so a listing can never lead a read out of its directory. */
function isEntryName(name: string): boolean {
  return /^[^/\u0000-\u001f]{1,128}$/.test(name) && name !== '.' && name !== '..'
}

// --- volumes -------------------------------------------------------------------------------

/** Filesystems that hold a person's files on a disk of this machine. Network (nfs, cifs), virtual
 *  (proc, tmpfs, overlay, squashfs of a snap) and FUSE ones are left out: statfs of a stale network
 *  mount can block. */
const DISK_FS = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'jfs', 'reiserfs', 'bcachefs', 'vfat', 'exfat', 'ntfs', 'ntfs3', 'hfsplus', 'apfs'])
/** Mounts no one counts as a disk of theirs: the system's own, boot partitions, snaps, containers,
 *  and the files a container is given by bind mounts (/etc/hostname, /etc/hosts). Disks a desktop
 *  mounts for a person under /run/media are theirs, though the rest of /run is not. */
const SKIPPED_MOUNTS = ['/proc', '/sys', '/dev', '/run', '/etc', '/boot', '/snap', '/var/snap', '/var/lib/docker', '/var/lib/containers', '/var/lib/kubelet']
const PERSONAL_MOUNTS = ['/run/media/', '/media/', '/mnt/']

function skippedMount(path: string): boolean {
  if (PERSONAL_MOUNTS.some((p) => path.startsWith(p))) return false
  return SKIPPED_MOUNTS.some((p) => path === p || path.startsWith(`${p}/`))
}

/** A path from /proc/self/mounts, where a space, tab, newline and backslash are octal escapes. */
function unescapeMount(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)))
}

/** Where `path` comes in LINUX_SPACE_PATHS: after them all when it is not one. */
function spaceRank(path: string): number {
  const i = (LINUX_SPACE_PATHS as readonly string[]).indexOf(path)
  return i < 0 ? LINUX_SPACE_PATHS.length : i
}

/** One mount: its source, where it is mounted, its filesystem type, and (from mountinfo) the
 *  folder or file of that filesystem it shows, `/` for the whole of it. */
type MountEntry = { source: string; path: string; type: string; root: string }

/** /proc/self/mountinfo's lines, or /proc/self/mounts' (`<source> <path> <type> <options> 0 0`),
 *  with their octal escapes undone; at most 4,096. */
export function mountEntries(text: unknown): MountEntry[] {
  if (typeof text !== 'string') return []
  const out: MountEntry[] = []
  for (const line of text.split('\n').slice(0, 4096)) {
    const f = line.split(' ')
    if (/^\d+$/.test(f[0] ?? '') && /^\d+:\d+$/.test(f[2] ?? '')) {
      // mountinfo: <id> <parent> <major:minor> <root> <path> <options> [<optional>…] - <type> <source> <super options>
      const sep = f.indexOf('-', 6)
      if (sep < 0 || !f[3] || !f[4] || !f[sep + 1] || !f[sep + 2]) continue
      out.push({ source: unescapeMount(f[sep + 2]!), path: unescapeMount(f[4]), type: f[sep + 1]!, root: unescapeMount(f[3]) })
    } else if (f[0] && f[1] && f[2]) {
      out.push({ source: unescapeMount(f[0]), path: unescapeMount(f[1]), type: f[2], root: '/' })
    }
  }
  return out
}

/** Which of two mounts of one disk names it better: the one at `mainPath`; one of LINUX_SPACE_PATHS; else the one that
 *  shows more of the filesystem (its own root, not a folder or a file bound in from it, such as a
 *  container's /config.yaml); else the one nearer the root; else the one listed first. */
function namesBetter(a: MountEntry, than: MountEntry, mainPath: string | null): boolean {
  // Where the machine's own figures were read names its disk, so one disk is never two rows.
  if (mainPath !== null && (a.path === mainPath) !== (than.path === mainPath)) return a.path === mainPath
  const depth = (p: string) => p.split('/').filter(Boolean).length
  const rank = spaceRank(a.path) - spaceRank(than.path)
  if (rank !== 0) return rank < 0
  if (depth(a.root) !== depth(than.root)) return depth(a.root) < depth(than.root)
  return depth(a.path) < depth(than.path)
}

/** A mount's name as a person knows it: a desktop's removable disk by its label (the last part of
 *  /run/media/<user>/<label>, /media/<label>), anything else by where it is mounted. */
function mountName(path: string): string {
  if (PERSONAL_MOUNTS.slice(0, 2).some((p) => path.startsWith(p))) {
    const last = path.split('/').filter(Boolean).pop()
    if (last) return last
  }
  return path
}

/**
 * The volumes a person thinks of as this machine's disks, from /proc/self/mounts: each local
 * filesystem on a block device (not a loop device), and each ZFS pool, once per disk (a btrfs disk
 * mounted at several subvolumes, a pool's datasets: one space), at the mount that names it best
 * (namesBetter). A pool is marked with its name: its space is the pool's (`zfs list`), never one
 * dataset's. The main one is the disk mounted at `mainPath`, the path the machine's own disk
 * figures were read at (LINUX_SPACE_PATHS); when no disk is mounted there (a container's root is
 * an overlay), none is, and the machine's own figures stand for it. Takes /proc/self/mountinfo or
 * /proc/self/mounts.
 */
export function linuxVolumePlaces(text: unknown, mainPath: string | null = null): VolumePlace[] {
  const disks = new Map<string, MountEntry & { pool?: string }>()
  for (const entry of mountEntries(text)) {
    const { source, path, type } = entry
    if (!DISK_FS.has(type)) continue
    const zfs = type === 'zfs'
    if (!zfs && (!source.startsWith('/dev/') || /^\/dev\/(loop|zram|ram)\d/.test(source))) continue
    if (!path.startsWith('/') || skippedMount(path)) continue
    const pool = zfs ? source.split('/')[0]! : undefined
    if (pool !== undefined && !ZFS_POOL.test(pool)) continue
    const key = pool !== undefined ? `zfs:${pool}` : source
    const held = disks.get(key)
    if (held === undefined || namesBetter(entry, held, mainPath)) disks.set(key, { ...entry, ...(pool !== undefined ? { pool } : {}) })
  }
  const places: VolumePlace[] = [...disks.values()].map(({ path, pool }) => ({ path, name: mountName(path), ...(pool !== undefined ? { pool } : {}) }))
  const main = mainPath === null ? undefined : places.find((v) => v.path === mainPath)
  if (main) main.main = true
  return [...(main ? [main] : []), ...places.filter((v) => v !== main)]
}

/** `zfs list -Hp -o name,used,available -d 0 <pools>`: each pool's bytes used (its datasets and
 *  snapshots together) and available, by name. */
export function parseZfsList(text: unknown): Map<string, { used: number; available: number }> {
  const out = new Map<string, { used: number; available: number }>()
  if (typeof text !== 'string' || text.length > ZFS_MAX_BYTES) return out
  for (const line of text.split('\n')) {
    const [name, used, available] = line.split('\t')
    if (!name || !ZFS_POOL.test(name) || !/^\d{1,19}$/.test(used ?? '') || !/^\d{1,19}$/.test(available ?? '')) continue
    const u = Number(used)
    const a = Number(available)
    if (Number.isSafeInteger(u) && Number.isSafeInteger(a) && Number.isSafeInteger(u + a) && u + a > 0) out.set(name, { used: u, available: a })
  }
  return out
}

// --- the reader ------------------------------------------------------------------------------


export type LinuxSystemOptions = {
  readFile?: ReadFile
  readDir?: ReadDir
  exec?: ExecFile
  mono?: () => number
  statfs?: StatFs
  /** For the list of disks: statfs off the worker's thread. */
  statfsAsync?: StatFsAsync
  platform?: string
  heavyAllowed?: () => boolean
}

/**
 * Reads a Linux computer's network, disk, GPU, battery and temperatures, each on its own cadence
 * (the same as a Mac's: src/mac-system.ts). `refresh()` reads what is due (with every reading),
 * side by side; `snapshot()` gives what is known now, with ages. Never throws; on any other
 * platform it reads nothing and `snapshot()` is null.
 */
export class LinuxSystemReader {
  private readonly readFile: ReadFile
  private readonly readDir: ReadDir
  private readonly exec: ExecFile
  private readonly mono: () => number
  private readonly statfs: StatFs
  private readonly platform: string
  /** False while optional work should wait: the GPU read (the only one that may start a child
   *  process) and the temperatures are skipped then, and what they last read is carried until it
   *  is too old. */
  private readonly heavyAllowed: () => boolean
  private iface: { name: string; at: number } | null = null
  private netCounters: { iface: string; rx: number; tx: number; at: number } | null = null
  private net: Held<NetReading> | null = null
  private diskCounters: { byName: Map<string, { read: number; write: number }>; at: number } | null = null
  private diskIo: Held<{ read: number; write: number }> | null = null
  private diskIoTriedAt = Number.NEGATIVE_INFINITY
  private gpu: Held<number> | null = null
  private nvidiaDevices: Held<GpuDevice[]> | null = null
  private amdDevices: Held<GpuDevice[]> | null = null
  private readonly nvidia = new NvidiaQuery()
  private readonly amd: AmdSmi
  private gpuTriedAt = Number.NEGATIVE_INFINITY
  /** The hwmon chips' and thermal zones' figures, from the temperature part. */
  private sensorTemp: Held<TempReading> | null = null
  private tempTriedAt = Number.NEGATIVE_INFINITY
  /** nvidia-smi's hottest GPU, from the GPU part, which asks it in the run for its utilisation. */
  private nvidiaTemp: Held<number | null> | null = null
  private battery: Held<BatteryReading> | null = null
  private batteryTriedAt = Number.NEGATIVE_INFINITY
  private space: Held<{ total: number; used: number }> | null = null
  private spaceTriedAt = Number.NEGATIVE_INFINITY
  private volumes: Held<VolumeReading[]> | null = null
  private volumesTriedAt = Number.NEGATIVE_INFINITY
  private readonly statfsVolume: StatFsAsync
  private readonly volumesPending = new Set<string>()
  private readonly volumesSlow = new Set<string>()
  /** Where the machine's own disk figures were last read (readSpace), the main disk's mount. */
  private spacePath: string | null = null
  private running: Promise<void> | null = null
  private runningSince = 0
  /** Parts whose last read has not returned. */
  private readonly busy = new Set<string>()

  constructor(options: LinuxSystemOptions = {}) {
    this.readFile = options.readFile ?? ((path) => readTextBounded(path))
    this.readDir = options.readDir ?? listDir
    this.exec = options.exec ?? linuxSystemRunBounded
    this.mono = options.mono ?? (() => performance.now())
    this.statfs = options.statfs ?? realStatfs
    const sync = options.statfs
    this.statfsVolume = options.statfsAsync ?? (sync ? async (path) => sync(path) : realStatfsAsync)
    this.platform = options.platform ?? process.platform
    this.heavyAllowed = options.heavyAllowed ?? (() => true)
    this.amd = new AmdSmi({ exec: this.exec, mono: this.mono, home: process.env.HOME ?? null })
  }

  /** Reads what is due. A refresh still running is joined, not started again, until
   *  REFRESH_DEADLINE_MS: one stuck on a file that never answers is then left behind, so the
   *  parts that do answer are read again. */
  refresh(): Promise<void> {
    if (this.platform !== 'linux') return Promise.resolve()
    const now = this.mono()
    if (this.running && (now - this.runningSince >= REFRESH_DEADLINE_MS || now < this.runningSince)) this.running = null
    if (!this.running) {
      this.runningSince = now
      const run: Promise<void> = this.readDue().finally(() => {
        if (this.running === run) this.running = null
      })
      this.running = run
    }
    return this.running
  }

  /** Runs one part's read, unless its last one has not returned: a read hung in the kernel holds
   *  one of Node's few file threads, and a second and a third would leave none for anything else. */
  private part(name: string, job: () => Promise<void>): Promise<void> | null {
    if (this.busy.has(name)) return null
    this.busy.add(name)
    return job()
      .catch(() => undefined)
      .finally(() => {
        this.busy.delete(name)
      })
  }

  /** What is known now: each part with its age, or null where there is nothing young enough. */
  snapshot(): MacSystem | null {
    if (this.platform !== 'linux') return null
    return systemSnapshot({ net: this.net, diskIo: this.diskIo, space: this.space, volumes: this.volumes, gpu: this.gpu, devices: [this.nvidiaDevices, this.amdDevices], battery: this.battery, temp: heldTemp(this.sensorTemp, this.nvidiaTemp, this.mono()) }, this.mono())
  }

  private async readDue(): Promise<void> {
    const now = this.mono()
    const jobs: (Promise<void> | null)[] = []
    const route = !this.iface || now - this.iface.at >= SYSTEM_CADENCE.routeMs || now < this.iface.at
    jobs.push(this.part('net', () => (route ? this.readRoute().then(() => this.readNet()) : this.readNet())))
    if (due(this.diskIoTriedAt, now, SYSTEM_CADENCE.diskIoMs)) jobs.push(this.part('disk', () => this.readDiskIo(now)))
    if (due(this.gpuTriedAt, now, SYSTEM_CADENCE.gpuMs) && this.heavy()) jobs.push(this.part('gpu', () => this.readGpu(now)))
    // Its own part, so a sensor that never answers holds up no other reading, and no other holds
    // it up: nvidia-smi's figure comes from the GPU part, and the two meet in snapshot().
    if (due(this.tempTriedAt, now, SYSTEM_CADENCE.tempMs) && this.heavy()) jobs.push(this.part('temp', () => this.readTemp(now)))
    if (due(this.batteryTriedAt, now, SYSTEM_CADENCE.batteryMs)) jobs.push(this.part('battery', () => this.readBattery(now)))
    if (due(this.spaceTriedAt, now, SYSTEM_CADENCE.spaceMs)) this.readSpace(now)
    if (due(this.volumesTriedAt, now, SYSTEM_CADENCE.spaceMs)) jobs.push(this.part('volumes', () => this.readVolumes(now)))
    await Promise.all(jobs)
  }

  /** Every local volume (linuxVolumePlaces), each with its space. */
  private async readVolumes(now: number): Promise<void> {
    this.volumesTriedAt = now
    const mounts = (await this.file(PROC_MOUNTINFO_PATH)) ?? (await this.file(PROC_MOUNTS_PATH))
    // Kept as it was only when the list could not be read: a disk taken out goes at once.
    if (mounts === null) return
    const places = linuxVolumePlaces(mounts, this.spacePath)
    const pools = [...new Set(places.flatMap((p) => (p.pool ? [p.pool] : [])))]
    const sizes = pools.length > 0 ? await this.zfsPools(pools) : new Map<string, { used: number; available: number }>()
    // A pool's space is the pool's, from zfs; with no answer from it, the pool is left out.
    const statfs: StatFsAsync = (path) => {
      const place = places.find((p) => p.path === path)
      if (!place?.pool) return this.statfsVolume(path)
      const size = sizes.get(place.pool)
      return Promise.resolve(size ? { bsize: 1, blocks: size.used + size.available, bavail: size.available } : null)
    }
    const volumes = await readVolumes(places, statfs, this.volumesPending, VOLUME_DEADLINE_MS, VOLUME_READS_MAX, this.volumesSlow)
    this.volumes = heldVolumes(places, volumes, this.volumes, now)
  }

  /** Each of `pools`' use, from the first `zfs` that answers; empty when none does. */
  private async zfsPools(pools: readonly string[]): Promise<Map<string, { used: number; available: number }>> {
    for (const file of ZFS_PATHS) {
      const out = await this.run(file, ['list', '-Hp', '-o', 'name,used,available', '-d', '0', ...pools.slice(0, MAX_VOLUMES)], ZFS_MAX_BYTES)
      if (out !== null) return parseZfsList(out)
    }
    return new Map()
  }

  private heavy(): boolean {
    try {
      return this.heavyAllowed()
    } catch {
      return false
    }
  }

  private async file(path: string): Promise<string | null> {
    try {
      const text = await this.readFile(path)
      return typeof text === 'string' ? text : null
    } catch {
      return null
    }
  }

  private async dir(path: string): Promise<string[] | null> {
    try {
      const names = await this.readDir(path)
      return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string' && isEntryName(name)) : null
    } catch {
      return null
    }
  }

  private async run(file: string, args: readonly string[], maxBuffer: number): Promise<string | null> {
    try {
      const out = await this.exec(file, args, { timeout: TIMEOUT_MS, maxBuffer })
      return out.error ? null : out.stdout
    } catch {
      return null
    }
  }

  private async readRoute(): Promise<void> {
    const name = parseProcNetRoute(await this.file(PROC_NET_ROUTE_PATH)) ?? parseProcNetIpv6Route(await this.file(PROC_NET_IPV6_ROUTE_PATH))
    // No default route (offline): nothing to read until there is one again.
    this.iface = name ? { name, at: this.mono() } : null
    if (!name) this.netCounters = null
  }

  private async readNet(): Promise<void> {
    const iface = this.iface?.name
    if (!iface) return
    const counters = parseProcNetDev(await this.file(PROC_NET_DEV_PATH), iface)
    const at = this.mono()
    if (!counters) {
      // The interface went away: find the default route again with the next reading.
      this.iface = null
      return
    }
    const last = this.netCounters
    let rates: { rx: number; tx: number } | null = null
    if (last && last.iface === iface && counters.rx >= last.rx && counters.tx >= last.tx) {
      const seconds = (at - last.at) / 1000
      if (seconds >= 0.5) rates = { rx: Math.round((counters.rx - last.rx) / seconds), tx: Math.round((counters.tx - last.tx) / seconds) }
    }
    this.netCounters = { iface, ...counters, at }
    // The kernel's name finds the counters; what is shown and published is that name in the
    // shape a beacon carries, which nearly every one already has (`9lives` becomes `lives`).
    this.net = { value: { iface: interfaceLabel(iface), rxBytesPerSec: rates?.rx ?? null, txBytesPerSec: rates?.tx ?? null }, at }
  }

  private async readDiskIo(now: number): Promise<void> {
    this.diskIoTriedAt = now
    // The listing is read each time, so a disk plugged in since is counted from its second read.
    const [listing, text] = await Promise.all([this.dir(SYS_BLOCK_PATH), this.file(PROC_DISKSTATS_PATH)])
    const stats = parseDiskstats(text, physicalDisks(listing))
    const at = this.mono()
    if (!stats || stats.size === 0) return
    const last = this.diskCounters
    this.diskCounters = { byName: stats, at }
    if (!last) return
    const seconds = (at - last.at) / 1000
    if (!(seconds >= 0.5)) return
    // Per disk, so a disk that appears, goes or resets its counters costs only its own share.
    let read = 0
    let write = 0
    for (const [name, now] of stats) {
      const before = last.byName.get(name)
      if (!before || now.read < before.read || now.write < before.write) continue
      read += now.read - before.read
      write += now.write - before.write
    }
    this.diskIo = { value: { read: Math.round(read / seconds), write: Math.round(write / seconds) }, at }
  }

  private async readGpu(now: number): Promise<void> {
    this.gpuTriedAt = now
    // One after the other, as every read of a driver's file here is: see `readSupply`.
    const amd = await this.readAmd()
    // AMD's own tool first; the driver's one figure where there is no tool, or it gives none.
    const amdPercent = highest(amd ?? [], 'percent') ?? (await this.readDrmBusy())
    const smi = await this.readNvidia()
    // With an AMD figure to go by, NVIDIA's GPUs still listed from the last run count as well.
    const held = this.nvidiaDevices && amdPercent !== null && now - this.nvidiaDevices.at <= SYSTEM_MAX_AGE.gpuMs ? highest(this.nvidiaDevices.value, 'percent') : null
    const nvidia = parseNvidiaSmi(smi) ?? held
    const percent = amdPercent === null ? nvidia : nvidia === null ? amdPercent : Math.max(amdPercent, nvidia)
    if (percent !== null) this.gpu = { value: percent, at: this.mono() }
    if (amd && amd.length > 0) this.amdDevices = { value: amd, at: this.mono() }
    const listed = parseNvidiaDevices(smi)
    if (listed.length > 0) this.nvidiaDevices = { value: listed, at: this.mono() }
    this.nvidiaTemp = { value: parseNvidiaSmiTemp(smi), at: this.mono() }
  }

  /** The CPU's and the GPU's temperature from the hwmon chips (hwmonTemps), else the CPU's
   *  thermal zone. */
  private async readTemp(now: number): Promise<void> {
    this.tempTriedAt = now
    const chips: HwmonChip[] = []
    for (const entry of ((await this.dir(SYS_HWMON_PATH)) ?? []).filter((n) => /^hwmon\d{1,4}$/.test(n)).sort().slice(0, MAX_HWMON)) {
      const dir = `${SYS_HWMON_PATH}/${entry}`
      const name = (await this.file(`${dir}/name`))?.trim()
      if (!name || !(isCpuChip(name) || isGpuChip(name))) continue
      // A GPU that is asleep is not asked: reading its sensor would wake it.
      if (isGpuChip(name) && isRuntimeSuspended(await this.file(`${dir}/device/power/runtime_status`))) continue
      const files = ((await this.dir(dir)) ?? []).filter((f) => /^temp\d{1,2}_input$/.test(f)).sort().slice(0, MAX_HWMON_INPUTS)
      const inputs: HwmonChip['inputs'] = []
      for (const file of files) {
        const label = await this.file(`${dir}/${file.replace(/_input$/, '_label')}`)
        inputs.push({ label, milli: await this.file(`${dir}/${file}`) })
      }
      chips.push({ name, inputs })
    }
    const { cpuC, gpuC } = hwmonTemps(chips)
    const cpu = cpuC ?? (await this.cpuZoneTemp())
    if (cpu !== null || gpuC !== null) this.sensorTemp = { value: { cpuC: cpu, gpuC }, at: this.mono() }
  }

  /** The hottest thermal zone that is the CPU's (isCpuZone), for a CPU without a hwmon chip. */
  private async cpuZoneTemp(): Promise<number | null> {
    let best: number | null = null
    for (const zone of ((await this.dir(SYS_THERMAL_PATH)) ?? []).filter((n) => /^thermal_zone\d{1,3}$/.test(n)).sort().slice(0, MAX_HWMON)) {
      if (!isCpuZone(await this.file(`${SYS_THERMAL_PATH}/${zone}/type`))) continue
      const c = parseMilliC(await this.file(`${SYS_THERMAL_PATH}/${zone}/temp`))
      if (c !== null) best = best === null ? c : Math.max(best, c)
    }
    return best
  }

  /** The busiest card that gives a `gpu_busy_percent`. A card that is asleep is passed over:
   *  reading the figure wakes it on all but the newest kernels, and it would stay awake for as
   *  long as it keeps being asked. */
  private async readDrmBusy(): Promise<number | null> {
    const names = await this.dir(SYS_DRM_PATH)
    if (!names) return null
    // card0, card1: not their connectors (card0-DP-1) or render nodes (renderD128).
    const cards = names.filter((name) => /^card\d{1,3}$/.test(name)).slice(0, MAX_GPUS)
    let best: number | null = null
    for (const card of cards) {
      const device = `${SYS_DRM_PATH}/${card}/device`
      if (isRuntimeSuspended(await this.file(`${device}/power/runtime_status`))) continue
      const value = parseGpuBusyPercent(await this.file(`${device}/gpu_busy_percent`))
      if (value !== null) best = best === null ? value : Math.max(best, value)
    }
    return best
  }

  /** AMD's own tool, only where its driver runs a GPU, and not while any of them is asleep:
   *  `amd-smi` asks every one, and would wake those. */
  private async readAmd(): Promise<GpuDevice[] | null> {
    const addresses = ((await this.dir(AMDGPU_DRIVER_PATH)) ?? []).filter(isPciAddress).slice(0, MAX_GPUS)
    if (addresses.length === 0) return null
    for (const address of addresses) {
      if (isRuntimeSuspended(await this.file(`${SYS_PCI_DEVICES_PATH}/${address}/power/runtime_status`))) return null
    }
    return this.amd.read()
  }

  /** NVIDIA's own tool, only where its driver is loaded (the driver makes this /proc file), and
   *  not while any NVIDIA GPU is asleep: `nvidia-smi` asks every one, and wakes those. */
  private async readNvidia(): Promise<string | null> {
    if ((await this.file(NVIDIA_VERSION_PATH)) === null) return null
    const addresses = ((await this.dir(NVIDIA_GPUS_PATH)) ?? []).filter(isPciAddress).slice(0, MAX_GPUS)
    if (addresses.length > 0) {
      for (const address of addresses) {
        if (isRuntimeSuspended(await this.file(`${SYS_PCI_DEVICES_PATH}/${address}/power/runtime_status`))) return null
      }
    }
    try {
      const out = await this.nvidia.run(this.exec, NVIDIA_SMI_PATH, { timeout: TIMEOUT_MS, maxBuffer: NVIDIA_SMI_MAX_BYTES })
      return out.error ? null : out.stdout
    } catch {
      return null
    }
  }

  private async readBattery(now: number): Promise<void> {
    this.batteryTriedAt = now
    const names = await this.dir(SYS_POWER_SUPPLY_PATH)
    // No such directory: this kernel has no power supplies to ask about, which is not the same
    // as a computer without a battery.
    if (!names) return
    const supplies: PowerSupply[] = []
    for (const name of names.sort().slice(0, MAX_SUPPLIES)) supplies.push(await this.readSupply(name))
    // Entries, but not one whose type could be read: the read failed; it says nothing.
    if (supplies.length > 0 && supplies.every((supply) => attribute(supply, 'type') === null)) return
    this.battery = { value: parsePowerSupplies(supplies), at: this.mono() }
  }

  /** One supply's files, and no more of them than its kind needs. A mouse's or a headset's
   *  battery is asked only what it is (`type`, `scope`): asked for its charge, its driver may
   *  put the question to the device itself, over Bluetooth, and wait for the answer. The files
   *  are read one at a time. A driver that hangs holds its lock, so every other read of that
   *  battery would wait behind it, each on one of Node's four file threads: nine at once would
   *  leave none for /proc, and so for the process list and the network. */
  private async readSupply(name: string): Promise<PowerSupply> {
    const dir = `${SYS_POWER_SUPPLY_PATH}/${name}`
    const type = await this.file(`${dir}/type`)
    if (type === null) return {}
    if (type.trim() !== 'Battery') return { type, online: await this.file(`${dir}/online`) }
    const scope = await this.file(`${dir}/scope`)
    if (scope !== null && scope.trim() === 'Device') return { type, scope }
    const supply: Record<string, string | null> = { type, scope }
    for (const file of BATTERY_FILES) supply[file] = await this.file(`${dir}/${file}`)
    return supply
  }

  private readSpace(now: number): void {
    this.spaceTriedAt = now
    let first: { total: number; used: number } | null = null
    let firstPath: string | null = null
    for (const path of LINUX_SPACE_PATHS) {
      let space: { total: number; used: number } | null = null
      try {
        space = diskSpaceOf(this.statfs(path))
      } catch {
        space = null
      }
      if (!space) continue
      if (!first) {
        first = space
        firstPath = path
      }
      if (space.total >= SPACE_MIN_BYTES) {
        this.space = { value: space, at: now }
        this.spacePath = path
        return
      }
    }
    if (first) {
      this.space = { value: first, at: now }
      this.spacePath = firstPath
    }
  }
}

