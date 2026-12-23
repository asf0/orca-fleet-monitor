// AMD GPUs, from AMD's own `amd-smi` (part of ROCm), as JSON:
//
//   amd-smi metric -u -p -c -t -m --json   what changes: utilisation, power, clocks, temperature,
//                                          video memory; every GPU reading
//   amd-smi static -a -d -l --json         what does not: the GPU's name, the driver's version and
//                                          the power limit; once, then every STATIC_MS
//
// The shapes are those of AMD's CLI source (github.com/ROCm/amdsmi, amdsmi_cli/amdsmi_commands.py)
// from ROCm 6.2 to today. A figure is `{ "value": 45, "unit": "W" }`, a bare number in older
// releases, or "N/A". The list of GPUs is the whole answer in ROCm 6 and under `gpu_data` later. The
// power limit is `limit.socket_power`, later `limit.ppt0.socket_power_limit`. In a virtual machine
// some of the flags do not exist, and a run that refuses them is made again without any.
//
// A GPU inside the CPU (an APU, such as a Ryzen AI Max's) differs: its clocks are under
// `apu_…` names, and what it works in is mostly the computer's own memory (GTT), beside a VRAM that may
// be only 512 MB. The larger of the two is taken for it, as amd-smi's own `monitor` does in ROCm 10.1.
// Checked on a Radeon 8060S with that release; discrete cards only against the source.
//
// It is a Python program and takes a few hundred ms to start, which is why the two are apart.
import { COUNT_LIMITS } from './bounds.ts'
import { driverVersion, gpuDevice } from './gpu-devices.ts'
import type { ExecFile } from './mac-memory.ts'
import type { GpuDevice } from './model.ts'

/** Where ROCm and the distributions' packages put it. Run by full path, so nothing on PATH stands in. */
export const AMD_SMI_PATHS = ['/opt/rocm/bin/amd-smi', '/usr/bin/amd-smi', '/usr/local/bin/amd-smi'] as const
export const AMD_METRIC_FLAGS = ['-u', '-p', '-c', '-t', '-m'] as const
export const AMD_STATIC_FLAGS = ['-a', '-d', '-l'] as const
/** Without flags it prints everything it knows, tens of KB for each GPU. */
export const AMD_SMI_MAX_BYTES = 1024 * 1024
const TIMEOUT_MS = 8_000
/** How long the name, driver and power limit stand before they are asked for again. */
export const STATIC_MS = 10 * 60_000
/** How long to leave an `amd-smi` that gave no GPU AMD_TRIES times in a row (it is not there, or
 *  this user may not read the GPUs). */
export const AMD_RETRY_MS = 10 * 60_000
export const AMD_TRIES = 3

type Json = Record<string, unknown>
const record = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {})
/** `{ value, unit }`, or the number itself. */
function figure(value: unknown): number | null {
  const v = typeof value === 'number' ? value : record(value).value
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** The GPUs in an answer, each a JSON object with its number under `gpu`. Whatever is printed
 *  before the JSON (a warning about groups, say) is passed over. */
function gpusOf(text: unknown): Json[] {
  if (typeof text !== 'string' || text.length > AMD_SMI_MAX_BYTES) return []
  const start = /^[[{]/m.exec(text)
  if (!start) return []
  let answer: unknown
  try {
    answer = JSON.parse(text.slice(start.index))
  } catch {
    return []
  }
  const list = Array.isArray(answer) ? answer : record(answer).gpu_data
  return Array.isArray(list) ? list.slice(0, COUNT_LIMITS.gpus).map(record).filter((gpu) => typeof gpu.gpu === 'number') : []
}

export type AmdStatic = { name: string | null; driver: string | null; powerLimitW: number | null; apu: boolean }
/** The bit of `asic.flags` that says the GPU is part of the CPU (libdrm's AMDGPU_IDS_FLAGS_FUSION). */
const FLAG_APU = 1

/** `amd-smi static`, by GPU number. */
export function parseAmdStatic(text: unknown): Map<number, AmdStatic> {
  const out = new Map<number, AmdStatic>()
  for (const gpu of gpusOf(text)) {
    const { market_name: name, flags } = record(gpu.asic)
    const limit = record(gpu.limit)
    out.set(gpu.gpu as number, {
      name: typeof name === 'string' && name.trim() && name !== 'N/A' ? name : null,
      driver: driverVersion(record(gpu.driver).version),
      powerLimitW: figure(record(limit.ppt0).socket_power_limit) ?? figure(limit.socket_power_limit) ?? figure(limit.socket_power),
      apu: typeof flags === 'number' && (flags & FLAG_APU) !== 0
    })
  }
  return out
}

/** `amd-smi metric`, with what `amd-smi static` said of each GPU. */
export function parseAmdMetric(text: unknown, statics: ReadonlyMap<number, AmdStatic> = new Map()): GpuDevice[] {
  return gpusOf(text).flatMap((gpu) => {
    const known = statics.get(gpu.gpu as number)
    const clock = record(gpu.clock)
    const temperature = record(gpu.temperature)
    const memory = record(gpu.mem_usage)
    // An Instinct card has a clock for each of its dies (gfx_0 to gfx_7): the fastest is shown.
    const dies = Object.keys(clock).filter((key) => /^gfx_\d+$/.test(key)).map((key) => record(clock[key]))
    const fastest = (key: 'clk' | 'max_clk'): number | null => {
      const values = dies.flatMap((die) => figure(die[key]) ?? [])
      return values.length > 0 ? Math.max(...values) : null
    }
    const usage = record(gpu.usage)
    const vram = figure(memory.total_vram)
    const gtt = figure(memory.total_gtt)
    const shared = (known?.apu === true || figure(usage.apu_average_gfx_activity) !== null) && gtt !== null && gtt > (vram ?? 0)
    const device = gpuDevice({
      index: gpu.gpu,
      name: known?.name ?? 'AMD GPU',
      percent: figure(usage.gfx_activity) ?? figure(usage.apu_average_gfx_activity),
      // Instinct cards have no edge sensor.
      tempC: figure(temperature.edge) ?? figure(temperature.hotspot) ?? figure(temperature.apu_temperature_gfx),
      // MiB, though amd-smi labels them MB.
      usedMiB: figure(shared ? memory.used_gtt : memory.used_vram),
      totalMiB: shared ? gtt : vram,
      shared,
      clockMHz: fastest('clk') ?? figure(clock.apu_average_gfxclk_frequency),
      maxClockMHz: fastest('max_clk') ?? figure(clock.apu_current_gfx_maxfreq),
      memClockMHz: figure(record(clock.mem_0).clk) ?? figure(clock.apu_average_uclk_frequency),
      powerW: figure(record(gpu.power).socket_power),
      powerLimitW: known?.powerLimitW,
      driver: known?.driver
    })
    return device ? [device] : []
  })
}

/** Reads this computer's AMD GPUs. Never throws; null when there is no reading. */
export class AmdSmi {
  private readonly exec: ExecFile
  private readonly mono: () => number
  private readonly env: Record<string, string>
  private file: string | null = null
  private retryAt = Number.NEGATIVE_INFINITY
  private failures = 0
  private statics: { value: Map<number, AmdStatic>; at: number } | null = null
  /** Commands whose flags this machine's amd-smi refused. */
  private readonly plain = new Set<string>()

  constructor(options: { exec: ExecFile; mono: () => number; home?: string | null }) {
    this.exec = options.exec
    this.mono = options.mono
    // Its first line is `#!/usr/bin/env python3`.
    this.env = { PATH: '/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C.UTF-8', ...(options.home ? { HOME: options.home } : {}) }
  }

  async read(): Promise<GpuDevice[] | null> {
    const now = this.mono()
    if (now < this.retryAt) return null
    const metric = await this.ask('metric', AMD_METRIC_FLAGS)
    if (metric === null || gpusOf(metric).length === 0) {
      this.file = null
      this.failures += 1
      if (this.failures >= AMD_TRIES) this.retryAt = now + AMD_RETRY_MS
      return null
    }
    this.failures = 0
    if (!this.statics || now - this.statics.at >= STATIC_MS) {
      const value = parseAmdStatic(await this.ask('static', AMD_STATIC_FLAGS))
      // One that failed is asked again with the next reading, and what was known stands meanwhile.
      if (value.size > 0) this.statics = { value, at: now }
    }
    return parseAmdMetric(metric, this.statics?.value)
  }

  private async ask(command: string, flags: readonly string[]): Promise<string | null> {
    for (const file of this.file ? [this.file] : AMD_SMI_PATHS) {
      const run = (args: readonly string[]) => this.exec(file, [command, ...args, '--json'], { timeout: TIMEOUT_MS, maxBuffer: AMD_SMI_MAX_BYTES, env: this.env })
      let out = await run(this.plain.has(command) ? [] : flags)
      if (out.error && !this.plain.has(command) && typeof out.error.code === 'number') {
        const plain = await run([])
        if (!plain.error) {
          this.plain.add(command)
          out = plain
        }
      }
      if (out.error?.code === 'ENOENT' || out.error?.code === 'EACCES') continue
      if (out.error) return null
      this.file = file
      return out.stdout
    }
    return null
  }
}
