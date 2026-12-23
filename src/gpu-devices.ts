// One reading per GPU: its utilisation, video memory, temperature, clocks and power, whichever of
// them its driver's own tool gives. NVIDIA's come from `nvidia-smi` (here), AMD's from `amd-smi`
// (src/amd-smi.ts). Used by this computer's readers, by the beacon and by the readings taken over
// SSH, so every figure is bounded in one place (`gpuDevice`): one out of shape is null, never guessed.
import { clipText, COUNT_LIMITS, TEXT_LIMITS } from './bounds.ts'
import { plausibleTemp } from './mac-system.ts'
import type { ExecFile, ExecResult } from './mac-memory.ts'
import type { GpuDevice } from './model.ts'

const MAX_INDEX = 65_535
/** 4 TiB: far more video memory than any one GPU has. */
const MAX_MIB = 2 ** 22
const MAX_MHZ = 20_000
const MAX_WATTS = 5_000

/** A finite number from `min` to `max` as a whole number, or null. */
function whole(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? Math.round(value) : null
}

/** One GPU's figures, each bounded; null without an index and a name to show it by. */
export function gpuDevice(raw: { [K in keyof GpuDevice]?: unknown }): GpuDevice | null {
  const index = whole(raw.index, 0, MAX_INDEX)
  const name = clipText(typeof raw.name === 'string' ? raw.name.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim() : '', TEXT_LIMITS.label)
  if (index === null || !name) return null
  const totalMiB = whole(raw.totalMiB, 1, MAX_MIB)
  return {
    index,
    name,
    percent: whole(raw.percent, 0, 100),
    tempC: plausibleTemp(raw.tempC),
    usedMiB: totalMiB === null ? null : whole(raw.usedMiB, 0, totalMiB),
    totalMiB,
    shared: totalMiB !== null && (raw.shared === true || raw.shared === 1),
    clockMHz: whole(raw.clockMHz, 0, MAX_MHZ),
    maxClockMHz: whole(raw.maxClockMHz, 1, MAX_MHZ),
    memClockMHz: whole(raw.memClockMHz, 0, MAX_MHZ),
    powerW: whole(raw.powerW, 0, MAX_WATTS),
    powerLimitW: whole(raw.powerLimitW, 1, MAX_WATTS),
    driver: driverVersion(raw.driver)
  }
}

/** The highest of one figure over several GPUs, or null when none gives it. */
export function highest(devices: readonly GpuDevice[], key: 'percent' | 'tempC'): number | null {
  const values = devices.flatMap((d) => d[key] ?? [])
  return values.length > 0 ? Math.max(...values) : null
}

/** A driver's version as its tool prints it ("550.54.15", "6.10.5"), or null. */
export function driverVersion(value: unknown): string | null {
  return typeof value === 'string' && /^\d[\w.+~-]{0,39}$/.test(value.trim()) ? value.trim() : null
}

// --- nvidia-smi ------------------------------------------------------------------------------

const FORMAT = '--format=csv,noheader,nounits'
/** What `nvidia-smi` is asked. The first two columns are what it was asked before 1.7, so
 *  parseNvidiaSmi and parseNvidiaSmiTemp read either answer; the name is last, so a comma in one
 *  cannot shift a figure. */
const NVIDIA_FIELDS = [
  'utilization.gpu',
  'temperature.gpu',
  'index',
  'memory.used',
  'memory.total',
  'clocks.current.graphics',
  'clocks.max.graphics',
  'clocks.current.memory',
  'power.draw',
  'power.limit',
  'driver_version',
  'name'
] as const
export const NVIDIA_COLUMNS = NVIDIA_FIELDS.length
export const NVIDIA_SMI_ARGS: readonly string[] = [`--query-gpu=${NVIDIA_FIELDS.join(',')}`, FORMAT]
/** Asked instead where a driver does not know one of those fields: only what every one has. */
export const NVIDIA_SMI_BASIC_ARGS: readonly string[] = ['--query-gpu=utilization.gpu,temperature.gpu,index,name', FORMAT]
const BASIC_COLUMNS = 4
/** One line of about 100 characters for each GPU. */
export const NVIDIA_SMI_MAX_BYTES = 16 * 1024
/** `nvidia-smi`'s exit code for an argument it does not accept, a field it does not know included. */
const EXIT_BAD_ARGUMENT = 2

/** Runs `nvidia-smi` with every field, and from the first time a driver refuses one, with only those
 *  every driver has, so an old one loses the new figures and none of the others. */
export class NvidiaQuery {
  private args = NVIDIA_SMI_ARGS

  async run(exec: ExecFile, file: string, options: Parameters<ExecFile>[2]): Promise<ExecResult> {
    const out = await exec(file, this.args, options)
    if (out.error?.code !== EXIT_BAD_ARGUMENT || this.args === NVIDIA_SMI_BASIC_ARGS) return out
    this.args = NVIDIA_SMI_BASIC_ARGS
    return exec(file, this.args, options)
  }
}

/** Each GPU in `nvidia-smi`'s answer to NVIDIA_SMI_ARGS or NVIDIA_SMI_BASIC_ARGS. A figure a GPU does
 *  not report is printed `[N/A]` or `[Not Supported]`, and is null. */
export function parseNvidiaDevices(text: unknown): GpuDevice[] {
  const devices: GpuDevice[] = []
  if (typeof text !== 'string' || text.length > NVIDIA_SMI_MAX_BYTES) return devices
  const figure = (cell: string | undefined): number | null => (cell !== undefined && /^\d{1,7}(?:\.\d{1,6})?$/.test(cell) ? Number(cell) : null)
  for (const line of text.split('\n')) {
    if (devices.length >= COUNT_LIMITS.gpus) break
    const cells = line.split(',').map((cell) => cell.trim())
    if (cells.length < BASIC_COLUMNS) continue
    const every = cells.length >= NVIDIA_COLUMNS
    const [percent, tempC, index, ...rest] = cells.map(figure)
    const [usedMiB, totalMiB, clockMHz, maxClockMHz, memClockMHz, powerW, powerLimitW] = every ? rest : []
    const device = gpuDevice({
      index,
      name: cells.slice((every ? NVIDIA_COLUMNS : BASIC_COLUMNS) - 1).join(', '),
      percent,
      tempC,
      usedMiB,
      totalMiB,
      clockMHz,
      maxClockMHz,
      memClockMHz,
      powerW,
      powerLimitW,
      driver: every ? cells[NVIDIA_COLUMNS - 2] : null
    })
    if (device) devices.push(device)
  }
  return devices
}
