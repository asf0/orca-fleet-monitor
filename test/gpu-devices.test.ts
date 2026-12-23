// Each GPU on its own: nvidia-smi's CSV (src/gpu-devices.ts), amd-smi's JSON (src/amd-smi.ts), the
// Linux reader over both, and the beacon that carries them. The shapes are the tools' own; every
// figure is invented.
import { assert, describe, test } from 'orca/testing'
import { AMD_METRIC_FLAGS, AMD_RETRY_MS, AMD_SMI_PATHS, AMD_STATIC_FLAGS, AMD_TRIES, AmdSmi, parseAmdMetric, parseAmdStatic, STATIC_MS } from '../src/amd-smi.ts'
import { BEACON_PREFIX, decodeBeacon, encodeBeacon } from '../src/beacon.ts'
import { gpuDevice, NVIDIA_SMI_ARGS, NVIDIA_SMI_BASIC_ARGS, NvidiaQuery, parseNvidiaDevices } from '../src/gpu-devices.ts'
import { LinuxSystemReader, parseNvidiaSmi, parseNvidiaSmiTemp } from '../src/linux-system.ts'
import type { ExecFile } from '../src/mac-memory.ts'
import type { GpuDevice, MacSystem } from '../src/model.ts'
import * as v110 from './fixtures/beacon-1.1.0.ts'
import { localSample } from './helpers.ts'

const w = (value: number, unit: string) => ({ value, unit })
const NA = 'N/A'
const NV = '45, 62, 0, 12288, 24576, 2520, 3105, 10501, 285.43, 450.00, 550.54.15, NVIDIA Example 4090\n[N/A], 41, 1, 512, 24576, 210, 3105, 405, [N/A], [Not Supported], 550.54.15, NVIDIA Example, Rev 2\n'
const none: GpuDevice = { index: 0, name: 'x', percent: null, tempC: null, usedMiB: null, totalMiB: null, shared: false, clockMHz: null, maxClockMHz: null, memClockMHz: null, powerW: null, powerLimitW: null, driver: null }
const RTX: GpuDevice = { index: 0, name: 'NVIDIA Example 4090', percent: 45, tempC: 62, usedMiB: 12_288, totalMiB: 24_576, shared: false, clockMHz: 2_520, maxClockMHz: 3_105, memClockMHz: 10_501, powerW: 285, powerLimitW: 450, driver: '550.54.15' }

/** A GPU inside the CPU, as ROCm 10.1 prints one: 512 MB of VRAM, the rest of its memory the
 *  computer's, its clocks under apu_ names, and no power limit. */
const APU_METRIC = {
  gpu_data: [
    {
      gpu: 0,
      usage: { gfx_activity: w(37, '%'), umc_activity: NA, apu_average_gfx_activity: w(36, '%') },
      power: { socket_power: w(88, 'W'), gfx_voltage: NA, apu_average_socket_power: w(87.6, 'W') },
      clock: { gfx_0: { clk: NA, max_clk: NA }, mem_0: { clk: NA }, apu_current_gfx_maxfreq: w(2900, 'MHz'), apu_average_gfxclk_frequency: w(2410, 'MHz'), apu_average_uclk_frequency: w(1000, 'MHz') },
      temperature: { edge: w(61, 'C'), hotspot: NA, mem: NA },
      mem_usage: { total_vram: w(512, 'MB'), used_vram: w(147, 'MB'), total_gtt: w(126_976, 'MB'), used_gtt: w(70_100, 'MB') }
    }
  ]
}
const APU_STATIC = { gpu_data: [{ gpu: 0, asic: { market_name: 'AMD Radeon Example', flags: 25 }, limit: { ppt0: { socket_power_limit: NA } }, driver: { name: 'amdgpu', version: NA } }] }
/** Two discrete cards as ROCm 6.2 prints them: a bare list, and the limit under another name. */
const CARDS_METRIC = [0, 1].map((gpu) => ({
  gpu,
  usage: { gfx_activity: w(90 - gpu * 80, '%') },
  power: { socket_power: w(210, 'W') },
  clock: { gfx_0: { clk: w(1700, 'MHz'), max_clk: w(2100, 'MHz') }, gfx_1: { clk: w(1900, 'MHz'), max_clk: w(2100, 'MHz') }, gfx_2: { clk: NA, max_clk: NA }, mem_0: { clk: w(900, 'MHz') } },
  temperature: { edge: gpu === 0 ? w(55, 'C') : NA, hotspot: w(71, 'C') },
  mem_usage: { total_vram: w(16_368, 'MB'), used_vram: w(4_000, 'MB'), total_gtt: w(64_000, 'MB'), used_gtt: w(9, 'MB') }
}))
const CARDS_STATIC = [0, 1].map((gpu) => ({ gpu, asic: { market_name: 'AMD Instinct Example' }, limit: { max_power: w(300, 'W'), socket_power: w(250, 'W') }, driver: { version: '6.8.5' } }))

describe('nvidia-smi, GPU by GPU', () => {
  test('every figure of each GPU, a comma in a name, and what a GPU does not report', () => {
    const devices = parseNvidiaDevices(NV)
    assert.deepEqual(devices[0], RTX)
    assert.deepEqual(devices[1], { ...RTX, index: 1, name: 'NVIDIA Example, Rev 2', percent: null, tempC: 41, usedMiB: 512, clockMHz: 210, memClockMHz: 405, powerW: null, powerLimitW: null })
    assert.deepEqual([parseNvidiaSmi(NV), parseNvidiaSmiTemp(NV)], [45, 62], 'the two figures read before are read from the same answer')
  })

  test('nothing from an older answer, an error or nonsense', () => {
    for (const text of ['12, 61\n', "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.\n", '', null, 'x'.repeat(20_000)]) assert.deepEqual(parseNvidiaDevices(text), [])
    assert.equal(parseNvidiaDevices(Array.from({ length: 40 }, () => NV.split('\n')[0]).join('\n')).length, 16)
    assert.deepEqual(parseNvidiaDevices('45, 62, 0, NVIDIA Example, Rev 2\n'), [{ ...none, name: 'NVIDIA Example, Rev 2', percent: 45, tempC: 62 }], 'the shorter answer of an old driver')
  })

  test('a driver that refuses a field is asked for the two it knows, from then on', async () => {
    const asked: (readonly string[])[] = []
    const exec: ExecFile = async (_file, args) => {
      asked.push(args)
      return args === NVIDIA_SMI_ARGS ? { error: Object.assign(new Error('not a valid field'), { code: 2 }), stdout: '' } : { error: null, stdout: '7, 40\n' }
    }
    const nvidia = new NvidiaQuery()
    const options = { timeout: 1, maxBuffer: 1 }
    assert.equal((await nvidia.run(exec, 'smi', options)).stdout, '7, 40\n')
    await nvidia.run(exec, 'smi', options)
    assert.deepEqual(asked, [NVIDIA_SMI_ARGS, NVIDIA_SMI_BASIC_ARGS, NVIDIA_SMI_BASIC_ARGS])
    // Any other failure (a driver that does not answer) is not taken for that.
    let runs = 0
    await new NvidiaQuery().run(async () => (runs++, { error: Object.assign(new Error('x'), { code: 9 }), stdout: '' }), 'smi', options)
    assert.equal(runs, 1)
  })
})

describe('amd-smi', () => {
  test('a GPU inside the CPU: its shared memory, not the 512 MB of VRAM, and its own clocks', () => {
    const statics = parseAmdStatic(JSON.stringify(APU_STATIC))
    assert.deepEqual(statics.get(0), { name: 'AMD Radeon Example', driver: null, powerLimitW: null, apu: true })
    const want: GpuDevice = { index: 0, name: 'AMD Radeon Example', percent: 37, tempC: 61, usedMiB: 70_100, totalMiB: 126_976, shared: true, clockMHz: 2_410, maxClockMHz: 2_900, memClockMHz: 1_000, powerW: 88, powerLimitW: null, driver: null }
    assert.deepEqual(parseAmdMetric(JSON.stringify(APU_METRIC), statics), [want])
    assert.deepEqual(parseAmdMetric(JSON.stringify(APU_METRIC)), [{ ...want, name: 'AMD GPU' }], 'told from its metrics too, before its name is known')
  })

  test('discrete cards: their VRAM however much memory they could borrow, the fastest die, the limit of each release', () => {
    const statics = parseAmdStatic(JSON.stringify(CARDS_STATIC))
    const cards = parseAmdMetric(JSON.stringify(CARDS_METRIC), statics)
    assert.deepEqual(cards[0], { index: 0, name: 'AMD Instinct Example', percent: 90, tempC: 55, usedMiB: 4_000, totalMiB: 16_368, shared: false, clockMHz: 1_900, maxClockMHz: 2_100, memClockMHz: 900, powerW: 210, powerLimitW: 250, driver: '6.8.5' })
    assert.equal(cards[1]!.tempC, 71, 'no edge sensor: the hot spot')
    assert.equal(statics.get(1)!.driver, '6.8.5')
    const later = parseAmdStatic(JSON.stringify({ gpu_data: [{ gpu: 0, limit: { ppt0: { socket_power_limit: w(203, 'W') }, ppt1: { socket_power_limit: NA } } }] }))
    assert.equal(later.get(0)!.powerLimitW, 203)
  })

  test('a warning before the JSON is passed over; anything else gives nothing', () => {
    assert.equal(parseAmdMetric(`WARNING: user is not in a group\n${JSON.stringify(APU_METRIC, null, 4)}`).length, 1)
    for (const text of ['', 'not json', '{"gpu_data": 5}', '[1, null]', '[{"gpu": "0"}]', '{ broken', null]) assert.deepEqual(parseAmdMetric(text), [])
    assert.deepEqual(parseAmdMetric('[{"gpu": 0, "usage": "N/A", "clock": [], "power": null}]'), [{ ...none, name: 'AMD GPU' }])
  })

  /** An amd-smi at `path` answering each command, and refusing flags when told to. */
  function fakeAmd(options: { path?: string; refuse?: boolean } = {}) {
    const state = { t: 0, metric: JSON.stringify(APU_METRIC) as string | null, runs: [] as string[] }
    const exec: ExecFile = async (file, args) => {
      state.runs.push([file, ...args].join(' '))
      const fail = (code: string | number) => ({ error: Object.assign(new Error('x'), { code }), stdout: '' })
      if (file !== (options.path ?? AMD_SMI_PATHS[1])) return fail('ENOENT')
      if (options.refuse && args.includes(args[0] === 'metric' ? '-u' : '-a')) return fail(2)
      if (args[0] === 'static') return { error: null, stdout: JSON.stringify(APU_STATIC) }
      return state.metric === null ? fail(1) : { error: null, stdout: state.metric }
    }
    return { state, amd: new AmdSmi({ exec, mono: () => state.t }) }
  }

  test('found once, then only the metrics are asked for, and the rest every ten minutes', async () => {
    const { state, amd } = fakeAmd()
    assert.equal((await amd.read())![0]!.name, 'AMD Radeon Example')
    const [first, second] = AMD_SMI_PATHS
    const metric = `metric ${AMD_METRIC_FLAGS.join(' ')} --json`
    assert.deepEqual(state.runs, [`${first} ${metric}`, `${second} ${metric}`, `${second} static ${AMD_STATIC_FLAGS.join(' ')} --json`])
    state.runs = []
    state.t = 30_000
    assert.equal((await amd.read())![0]!.name, 'AMD Radeon Example')
    assert.deepEqual(state.runs, [`${second} ${metric}`])
    state.t = STATIC_MS
    await amd.read()
    assert.equal(state.runs.length, 3)
  })

  test('flags a virtual machine refuses are left out from then on', async () => {
    const { state, amd } = fakeAmd({ path: AMD_SMI_PATHS[0], refuse: true })
    assert.equal((await amd.read())!.length, 1)
    state.runs = []
    await amd.read()
    assert.deepEqual(state.runs, [`${AMD_SMI_PATHS[0]} metric --json`])
  })

  test('one that gives nothing is left alone for a while, but not for one slow run', async () => {
    const { state, amd } = fakeAmd()
    state.metric = null
    for (let i = 0; i < AMD_TRIES; i += 1) assert.equal(await amd.read(), null)
    const runs = state.runs.length
    state.metric = JSON.stringify(APU_METRIC)
    assert.equal(await amd.read(), null)
    assert.equal(state.runs.length, runs, 'not run')
    state.t = AMD_RETRY_MS
    assert.equal((await amd.read())!.length, 1)
  })
})

describe('the Linux reader', () => {
  function linux(files: Record<string, string>, dirs: Record<string, string[]>) {
    const runs: string[] = []
    const state = { t: 0, failing: '' }
    const exec: ExecFile = async (file, args) => {
      runs.push(file)
      if (state.failing && file.endsWith(state.failing)) return { error: Object.assign(new Error('x'), { code: 9 }), stdout: '' }
      if (file.endsWith('nvidia-smi')) return { error: null, stdout: NV }
      return { error: null, stdout: JSON.stringify(args[0] === 'static' ? APU_STATIC : APU_METRIC) }
    }
    const reader = new LinuxSystemReader({ readFile: async (path) => files[path] ?? null, readDir: async (path) => dirs[path] ?? null, exec, mono: () => state.t, statfs: () => null, platform: 'linux' })
    return { runs, reader, state }
  }
  const AMD_DIR = { '/sys/bus/pci/drivers/amdgpu': ['0000:c6:00.0', 'bind', 'module'], '/sys/class/drm': ['card0'] }

  test('both tools: every GPU listed, the busiest as the GPU figure', async () => {
    const pc = linux({ '/proc/driver/nvidia/version': 'x' }, AMD_DIR)
    await pc.reader.refresh()
    const system = pc.reader.snapshot()!
    assert.deepEqual(system.devices!.map((d) => d.name), ['NVIDIA Example 4090', 'NVIDIA Example, Rev 2', 'AMD Radeon Example'])
    assert.deepEqual([system.gpu, system.devices!.map((d) => d.driver)], [{ percent: 45 }, ['550.54.15', '550.54.15', null]], 'each with its own driver')
    // One maker's tool failing once takes neither its own GPUs nor the other's.
    pc.state.t = 30_000
    pc.state.failing = 'nvidia-smi'
    await pc.reader.refresh()
    assert.equal(pc.reader.snapshot()!.devices!.length, 3)
    assert.equal(pc.reader.snapshot()!.gpu!.percent, 45, 'the busiest of those listed')
    pc.state.t = 80_000
    await pc.reader.refresh()
    assert.deepEqual(pc.reader.snapshot()!.devices!.map((d) => d.name), ['AMD Radeon Example'], 'until they are too old')
  })

  test('amd-smi only where the AMD driver runs a GPU, and never while one sleeps', async () => {
    const asleep = linux({ '/sys/bus/pci/devices/0000:c6:00.0/power/runtime_status': 'suspended\n' }, AMD_DIR)
    await asleep.reader.refresh()
    assert.deepEqual(asleep.runs, [])
    assert.equal(asleep.reader.snapshot()!.devices, undefined)
    const other = linux({}, { '/sys/class/drm': ['card0'] })
    await other.reader.refresh()
    assert.deepEqual(other.runs, [])
  })
})

describe('the beacon', () => {
  const meta = { run: 'run-a', seq: 7, intervalMs: 5_000 }
  const system: MacSystem = { net: null, disk: null, gpu: { percent: 45 }, battery: null, devices: [RTX, { ...RTX, index: 1, shared: true, powerLimitW: null, driver: null }] }
  const specs = { os: 'Example Linux 1.0', model: 'Example Tower', physicalCores: 8, maxMHz: 5_100 }

  test('round-trips each GPU and what the machine is; an older reader takes the line as before', () => {
    const line = encodeBeacon(localSample({ system, specs }), meta)!
    const back = decodeBeacon(line)!
    assert.deepEqual([back.system, back.specs], [system, specs])
    assert.equal(v110.decodeBeacon(line)!.cpu, back.cpu)
    const bare = decodeBeacon(encodeBeacon(localSample(), meta))!
    assert.equal('specs' in bare, false)
  })

  test('hostile rows are bounded or dropped', () => {
    const base = JSON.parse(encodeBeacon(localSample(), meta)!.slice(BEACON_PREFIX.length)) as Record<string, unknown>
    const wire = (extra: Record<string, unknown>) => decodeBeacon(BEACON_PREFIX + JSON.stringify({ ...base, ...extra }))!
    assert.equal(wire({ gd: [[0, ''], 'x', [-1, 'a'], [null, 'a'], {}] }).system, undefined)
    assert.deepEqual(wire({ gd: [[0, 'x', 400, 900, 9, 5, -1, 1e9, 'fast', 1e9, 0, 1, '<b>']] }).system, { net: null, disk: null, gpu: null, battery: null, devices: [{ ...none, totalMiB: 5, shared: true }] })
    assert.equal(wire({ gd: Array.from({ length: 200 }, () => [0, 'x']) }).system!.devices!.length, 16)
    assert.equal(wire({ sp: { o: 5, m: '', c: -1, x: 1e9 } }).specs, undefined)
    assert.equal(wire({ sp: { o: 'a\u202eb\n' + 'c'.repeat(500) } }).specs!.os!.length, 64)
  })

  test('a line too long sheds the rows before the per-core values, and keeps the GPU figure', () => {
    const many = Array.from({ length: 16 }, (_, index) => ({ ...RTX, index }))
    const line = encodeBeacon(localSample({ cores: 1_000, cpu: { total: 50, perCore: Array.from({ length: 1_000 }, () => 50) }, system: { ...system, devices: many } }), meta)!
    const back = decodeBeacon(line)!
    assert.equal(back.perCore!.length, 1_000)
    assert.deepEqual([back.system!.gpu, back.system!.devices], [{ percent: 45 }, undefined])
  })
})

test('gpuDevice: text on one line, bidirectional controls out, memory used never past its total', () => {
  assert.equal(gpuDevice({ index: 0, name: 'a\nb\u202e' })!.name, 'a b\ufffd')
  assert.equal(gpuDevice({ index: 0, name: 'x', usedMiB: 9, totalMiB: 5 })!.usedMiB, null)
  assert.equal(gpuDevice({ index: 0.4, name: 7 }), null)
})
