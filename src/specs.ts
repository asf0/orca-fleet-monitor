// What a machine is, as opposed to what it is doing: its operating system, its model, how many
// physical cores it has and their highest clock. Read once when the worker starts; nothing here
// changes while a machine runs. What a platform does not give without privileges is left out.
//
//   Linux    /etc/os-release, /sys/class/dmi/id (or the device tree's model), and each core's
//            topology and cpu0's highest frequency under /sys/devices/system/cpu
//   macOS    `sw_vers -productVersion` and `sysctl -n hw.model hw.physicalcpu`
//   Windows  Node's os.version() ("Windows 11 Pro")
import os from 'node:os'
import { clipText, TEXT_LIMITS } from './bounds.ts'
import { listDir, readTextBounded, type ReadDir, type ReadFile } from './linux-system.ts'
import { createRunBounded, SYSCTL_PATH, type ExecFile } from './mac-memory.ts'
import type { MachineSpecs } from './model.ts'

const SW_VERS_PATH = '/usr/bin/sw_vers'
const DMI_PATH = '/sys/class/dmi/id'
const CPU_PATH = '/sys/devices/system/cpu'
const MAX_CPUS = 4_096
const TIMEOUT_MS = 5_000
const specsRunBounded: ExecFile = createRunBounded()

/** What board makers leave in a field they did not fill in. */
const PLACEHOLDER = /^(?:to be filled by o\.?e\.?m\.?|default string|system (?:manufacturer|product name|version)|not (?:specified|applicable|available)|o\.?e\.?m\.?|unknown|none|n\/a|x+|0+)$/i

/** One line of text about a machine: control characters out, spaces single, bounded; '' for a
 *  placeholder. */
function line(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/ {2,}/g, ' ').trim()
  return PLACEHOLDER.test(text) ? '' : clipText(text, TEXT_LIMITS.label)
}

/** Specs from another machine or another source, bounded; null with nothing in them. */
export function machineSpecs(raw: { [K in keyof MachineSpecs]?: unknown }): MachineSpecs | null {
  const count = (value: unknown, max: number): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= max ? Math.round(value) : null)
  const osName = line(raw.os)
  const model = line(raw.model)
  const physicalCores = count(raw.physicalCores, MAX_CPUS)
  const maxMHz = count(raw.maxMHz, 20_000)
  const specs: MachineSpecs = { ...(osName ? { os: osName } : {}), ...(model ? { model } : {}), ...(physicalCores ? { physicalCores } : {}), ...(maxMHz ? { maxMHz } : {}) }
  return Object.keys(specs).length > 0 ? specs : null
}

/** PRETTY_NAME in /etc/os-release: "Ubuntu 24.04.1 LTS". */
export function parseOsRelease(text: unknown): string | null {
  const match = typeof text === 'string' ? /^PRETTY_NAME=(?:"([^"\n]*)"|'([^'\n]*)'|([^\n]*))/m.exec(text) : null
  return match ? line(match[1] ?? match[2] ?? match[3]) || null : null
}

/** "Dell Inc." and "Precision 7960 Tower" as one name; a product that already starts with its
 *  maker's name is not given it twice. */
export function modelName(vendor: unknown, product: unknown): string | null {
  const v = line(vendor)
  const p = line(product)
  if (!v || !p) return p || v || null
  return p.toLowerCase().startsWith(v.toLowerCase()) ? p : line(`${v} ${p}`)
}

/** How many physical cores: the different sets of threads that share one, a set a line as
 *  `topology/thread_siblings_list` gives it ("0,16" or "0-1"). */
export function countCores(lists: readonly unknown[]): number | null {
  const sets = new Set(lists.flatMap((text) => (typeof text === 'string' && /^\d[\d,-]*$/.test(text.trim()) ? [text.trim()] : [])))
  return sets.size > 0 ? sets.size : null
}

/** `cpuinfo_max_freq`, in kHz, as MHz. */
export function parseMaxFreq(text: unknown): number | null {
  return typeof text === 'string' && /^\d{4,9}\s*$/.test(text) ? Math.round(Number(text) / 1000) : null
}

async function linuxSpecs(readFile: ReadFile, readDir: ReadDir): Promise<MachineSpecs | null> {
  const cpus = ((await readDir(CPU_PATH)) ?? []).filter((name) => /^cpu\d{1,4}$/.test(name)).slice(0, MAX_CPUS)
  const siblings: (string | null)[] = []
  for (const cpu of cpus) siblings.push(await readFile(`${CPU_PATH}/${cpu}/topology/thread_siblings_list`))
  return machineSpecs({
    os: parseOsRelease((await readFile('/etc/os-release')) ?? (await readFile('/usr/lib/os-release'))),
    model: modelName(await readFile(`${DMI_PATH}/sys_vendor`), await readFile(`${DMI_PATH}/product_name`)) ?? (await readFile('/proc/device-tree/model')),
    // A core that is switched off lists no siblings: a count that misses some is not given.
    physicalCores: siblings.every((s) => s !== null) ? countCores(siblings) : null,
    maxMHz: parseMaxFreq(await readFile(`${CPU_PATH}/cpu0/cpufreq/cpuinfo_max_freq`))
  })
}

async function macSpecs(exec: ExecFile): Promise<MachineSpecs | null> {
  const run = async (file: string, args: readonly string[]): Promise<string> => {
    const out = await exec(file, args, { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 })
    return out.error ? '' : out.stdout.trim()
  }
  const version = await run(SW_VERS_PATH, ['-productVersion'])
  const [model, cores] = (await run(SYSCTL_PATH, ['-n', 'hw.model', 'hw.physicalcpu'])).split('\n')
  return machineSpecs({ os: /^\d+(?:\.\d+)*$/.test(version) ? `macOS ${version}` : null, model, physicalCores: /^\d{1,4}$/.test(cores?.trim() ?? '') ? Number(cores) : null })
}

/** This computer's specs, asked once; null where nothing could be read. Never rejects. */
export async function readSpecs(
  platform: string,
  deps: { readFile?: ReadFile; readDir?: ReadDir; exec?: ExecFile; osVersion?: () => string } = {}
): Promise<MachineSpecs | null> {
  try {
    if (platform === 'linux') return await linuxSpecs(deps.readFile ?? ((path) => readTextBounded(path)), deps.readDir ?? listDir)
    if (platform === 'darwin') return await macSpecs(deps.exec ?? specsRunBounded)
    if (platform === 'win32') return machineSpecs({ os: (deps.osVersion ?? os.version)() })
  } catch {
    // Left out, as anything that cannot be read is.
  }
  return null
}
