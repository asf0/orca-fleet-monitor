// GPU readings and specs over SSH (src/ssh.ts), and what the machine is (src/specs.ts): the setting, the
// one command and how ssh is run, the answer, the schedule, and the whole way to the snapshot. No
// test connects anywhere; the command is run in this computer's own sh. Every value is invented.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { CommandResult } from '../src/cli.ts'
import { mergeMachine, type MergeInput } from '../src/merge.ts'
import { DEFAULT_HEALTH } from '../src/health.ts'
import type { FleetSnapshot, SshReading } from '../src/model.ts'
import { startFleetMonitor, type FleetMonitor } from '../src/monitor.ts'
import { readSettings } from '../src/settings.ts'
import { countCores, machineSpecs, modelName, parseMaxFreq, parseOsRelease, readSpecs } from '../src/specs.ts'
import { createSshRunner, isSshAlias, parseSshAnswer, parseSshHosts, sshArgs, sshCandidates, sshCommand, SshReader, SSH_INTERVAL_MS, SSH_RETRY_MAX_MS, SSH_RETRY_MS, type SshTarget } from '../src/ssh.ts'
import { diagnosticsFor, envelope, errorResult, FakeCli, FakeTime, flush, okResult } from './helpers.ts'

const METRIC = JSON.stringify({ gpu_data: [{ gpu: 0, usage: { gfx_activity: { value: 12, unit: '%' } }, temperature: { edge: { value: 50, unit: 'C' } } }] }, null, 4)
const STATIC = JSON.stringify([{ gpu: 0, asic: { market_name: 'AMD Radeon Example' }, driver: { version: '6.8.5' } }])
const SPECS = `
@uname
Linux
6.1.0-test
x86_64

@os
NAME="Example"
PRETTY_NAME="Example Linux 1.0"

@vendor
Example Inc.

@product
Tower 9

@cpu
model name	: Example CPU 8-Core

@cores
0,8
1,9

@freq
5100000
`
const SHORT = `welcome to example\n\nFLEETMON-SSH-1\n\n@nvidia\n\n@amdgpu-gpu\n\n@amd-metric\n${METRIC}\n\n@end\n`
const FULL = `\nFLEETMON-SSH-1\n${SPECS}\n@nvidia\n\n@amdgpu-gpu\n\n@amd-metric\n${METRIC}\n\n@amd-static\n${STATIC}\n\n@end\n`
const failed = (stderr: string, over: Partial<CommandResult> = {}): CommandResult => ({ ...okResult(''), code: 255, stderr, ...over })

describe('the setting', () => {
  test('machine = alias, by commas, semicolons or lines; a name alone is its own alias', () => {
    const { hosts, invalid } = parseSshHosts('Build Box = build, lab=ubuntu@192.0.2.20;\n gpu-box \n, a=b = c')
    assert.deepEqual([...hosts], [['build box', 'build'], ['lab', 'ubuntu@192.0.2.20'], ['gpu-box', 'gpu-box'], ['a=b', 'c']])
    assert.deepEqual(invalid, [])
    assert.deepEqual([...parseSshHosts('ubuntu@192.0.2.20').hosts], [['192.0.2.20', 'ubuntu@192.0.2.20']], 'user@host alone: the machine named by its host')
    assert.deepEqual([readSettings({}).ssh.hosts.size, readSettings({ sshHosts: 7 }).ssh.hosts.size], [0, 0], 'off unless filled in')
  })

  test('nothing that ssh could read as an option, or a shell as more than a word', () => {
    for (const alias of ['-oProxyCommand=x', 'u@-x', 'a b', 'a;b', '$(x)', '', 'a/b', '@x', 'x'.repeat(200)]) assert.equal(isSshAlias(alias), false, alias)
    const { hosts, invalid } = parseSshHosts('box = -oProxyCommand, Two Words, = x')
    assert.equal(hosts.size, 0)
    assert.equal(invalid.length, 3)
  })
})

describe('the command', () => {
  test('ssh never asks, never trusts a new host, forwards nothing, and gets the alias as one word', () => {
    const args = sshArgs('box', false)
    for (const option of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ClearAllForwardings=yes', 'PermitLocalCommand=no', 'ControlMaster=no']) assert.equal(args[args.indexOf(option) - 1], '-o', option)
    assert.deepEqual(args.slice(-3), ['--', 'box', sshCommand(false)])
  })

  test('one line for sh, whatever the login shell: no quote, newline or ! inside', () => {
    for (const full of [true, false]) {
      const command = sshCommand(full)
      assert.match(command, /^exec \/bin\/sh -c '[^'\n!]+'$/)
      // It reads: no redirection to a file but /dev/null, nothing written, removed or installed.
      assert.equal(/[<>]|\b(?:rm|mv|cp|tee|sudo|curl|wget)\b/.test(command.replace(/\d?>\/dev\/null|<\/proc\/device-tree\/model/g, '')), false)
    }
    assert.ok(!sshCommand(false).includes('os-release') && !sshCommand(false).includes('static'))
  })

  test('it runs in a real sh, and its answer reads back', () => {
    if (process.platform !== 'linux') return
    const out = execFileSync('/bin/sh', ['-c', sshCommand(true)], { encoding: 'utf8' })
    const answer = parseSshAnswer(out)
    assert.ok(answer, out)
    assert.equal(answer.host.platform, 'linux')
    assert.ok(answer.host.release)
  })
})

describe('the command against stand-in tools', () => {
  /** Runs the real command in sh, with `tools` first on PATH and a PCI bus of our own. */
  function run(options: { tools: Record<string, string>; gpus: Record<string, string>; full?: boolean }) {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleetmon-'))
    try {
      for (const [name, body] of Object.entries(options.tools)) {
        writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`)
        chmodSync(path.join(dir, name), 0o755)
      }
      for (const [driver, status] of Object.entries(options.gpus)) {
        mkdirSync(path.join(dir, 'pci', driver, '0000:01:00.0', 'power'), { recursive: true })
        writeFileSync(path.join(dir, 'pci', driver, '0000:01:00.0', 'power', 'runtime_status'), `${status}\n`)
      }
      const command = sshCommand(options.full ?? true).replaceAll('/sys/bus/pci/drivers', path.join(dir, 'pci')).replaceAll('timeout 6', 'timeout 1')
      return parseSshAnswer(execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin` } }))!
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const metric = `echo '${METRIC.replace(/\n\s*/g, '')}'`
  const statics = `echo '${STATIC}'`
  const linux = process.platform === 'linux'

  test('an amd-smi that refuses the flags, saying so in JSON, is read from its second run', () => {
    if (!linux) return
    const a = run({ gpus: { amdgpu: 'active' }, tools: { 'amd-smi': `case "$*" in *-u*|*-a*) echo '{"error": "bad argument"}'; exit 2;; metric*) ${metric};; static*) ${statics};; esac` } })
    assert.deepEqual([a.devices[0]!.name, a.devices[0]!.percent, a.unread], ['AMD Radeon Example', 12, null])
  })

  test('an nvidia-smi too old for the new fields still gives its GPU', () => {
    if (!linux) return
    const a = run({ gpus: { nvidia: 'active' }, tools: { 'nvidia-smi': `case "$1" in *power.draw*) echo 'Field "x" is not a valid field to query.'; exit 2;; esac; echo '45, 62, 0, Example Old GPU'` } })
    assert.deepEqual([a.devices.length, a.devices[0]!.name, a.devices[0]!.percent, a.devices[0]!.tempC], [1, 'Example Old GPU', 45, 62])
  })

  test('one that hangs is ended and not run again, and the specs still come', () => {
    if (!linux) return
    const started = Date.now()
    const a = run({ gpus: { nvidia: 'active', amdgpu: 'active' }, tools: { 'nvidia-smi': 'exec sleep 20', 'amd-smi': `case "$1" in metric) ${metric};; *) ${statics};; esac` } })
    assert.ok(Date.now() - started < 8_000)
    assert.deepEqual([a.unread, a.devices.length, a.host.platform], ['nvidia', 1, 'linux'])
  })

  test('a GPU that is asleep is not asked, and that is no failure', () => {
    if (!linux) return
    const a = run({ gpus: { amdgpu: 'suspended', nvidia: 'suspended' }, tools: { 'amd-smi': metric, 'nvidia-smi': "echo '1, 2, 0, Woken'" } })
    assert.deepEqual([a.devices, a.unread], [[], null])
  })
})

describe('the answer', () => {
  test('a full one, whatever a login script printed first', () => {
    const a = parseSshAnswer(FULL)!
    assert.deepEqual(a.specs, { os: 'Example Linux 1.0', model: 'Example Inc. Tower 9', physicalCores: 2, maxMHz: 5_100 })
    assert.deepEqual(a.host, { platform: 'linux', arch: 'x64', release: '6.1.0-test', cpuModel: 'Example CPU 8-Core' })
    assert.deepEqual([a.devices[0]!.name, a.devices[0]!.percent, a.devices[0]!.driver, a.unread], ['AMD Radeon Example', 12, '6.8.5', null])
    const short = parseSshAnswer(SHORT.replace(/\n/g, '\r\n'), a.amdStatic)!
    assert.equal(short.devices[0]!.name, 'AMD Radeon Example', 'named by the last full one')
  })

  test('an AMD GPU amd-smi said nothing of; an answer cut short; another system', () => {
    assert.equal(parseSshAnswer('FLEETMON-SSH-1\n@amdgpu-gpu\n@end\n')!.unread, 'amd')
    assert.equal(parseSshAnswer('FLEETMON-SSH-1\n@nvidia-gpu\n@nvidia\nFailed to initialize NVML\n@end\n')!.unread, 'nvidia')
    assert.equal(parseSshAnswer('FLEETMON-SSH-1\n@end\n')!.unread, null)
    for (const text of ['', FULL.replace('@end', ''), "'exec' is not recognized", null]) assert.equal(parseSshAnswer(text), null)
  })
})

describe('when it runs', () => {
  function reader(answers: (alias: string, full: boolean) => CommandResult | Promise<CommandResult>) {
    const time = new FakeTime()
    const calls: string[] = []
    const changed: string[] = []
    const ssh = new SshReader({ runner: { run: async (alias, full) => (calls.push(`${alias}${full ? ' full' : ''}`), answers(alias, full)), stop: () => {} }, now: time.now, onChange: (id) => changed.push(id) })
    ssh.configure(parseSshHosts('Box = box').hosts)
    return { time, calls, changed, ssh }
  }
  const box = (over: Partial<SshTarget> = {}): SshTarget => ({ id: 'env-1', name: 'Box', wanted: true, ...over })

  test('only a linked machine, only while a panel is open and it sends no readings of its own', async () => {
    const r = reader((_alias, full) => okResult(full ? FULL : SHORT))
    r.ssh.tick([box(), box({ id: 'env-2', name: 'Other' })], false)
    r.ssh.tick([box({ wanted: false })], true)
    await flush()
    assert.deepEqual(r.calls, [])
    r.ssh.tick([box(), box({ id: 'env-2', name: 'Other' })], true)
    r.ssh.tick([box()], true)
    await flush()
    assert.deepEqual([r.calls, r.changed], [['box full'], ['env-1', 'env-1']], 'linked, then read; one call at a time')
    r.time.advance(SSH_INTERVAL_MS)
    r.ssh.tick([box()], true)
    await flush()
    assert.deepEqual(r.calls, ['box full', 'box'])
    const reading = r.ssh.readingOf('env-1')!
    assert.deepEqual([reading.at, reading.specs?.os, reading.host.cpuModel, reading.devices[0]!.name], [r.time.now(), 'Example Linux 1.0', 'Example CPU 8-Core', 'AMD Radeon Example'], 'what it is stays from the full answer')
  })

  test('an AMD GPU whose name did not come is asked for it with the next reading', async () => {
    let full = FULL.replace(/@amd-static[\s\S]*\n@end/, '@end')
    const r = reader((_alias, all) => okResult(all ? full : SHORT))
    r.ssh.tick([box()], true)
    await flush()
    assert.equal(r.ssh.readingOf('env-1')!.devices[0]!.name, 'AMD GPU')
    full = FULL
    r.time.advance(SSH_INTERVAL_MS)
    r.ssh.tick([box()], true)
    await flush()
    assert.deepEqual([r.calls, r.ssh.readingOf('env-1')!.devices[0]!.name], [['box full', 'box full'], 'AMD Radeon Example'])
  })

  test('an amd-smi that never gives a name is not asked for it every time', async () => {
    const r = reader((_alias, all) => okResult(all ? FULL.replace(/@amd-static[\s\S]*\n@end/, '@end') : SHORT))
    for (let i = 0; i < 8; i += 1) {
      r.ssh.tick([box()], true)
      await flush()
      r.time.advance(SSH_INTERVAL_MS)
    }
    assert.equal(r.calls.filter((call) => call === 'box full').length, 3)
    assert.equal(r.calls.length, 8)
  })

  test('a machine linked to another alias is never told of as not linked', () => {
    const seen: boolean[] = []
    const ssh: SshReader = new SshReader({ runner: { run: () => new Promise(() => {}), stop: () => {} }, now: () => 0, onChange: (id) => seen.push(ssh.linked(id)) })
    for (const setting of ['box = a', 'box = b', '']) {
      ssh.configure(parseSshHosts(setting).hosts)
      ssh.tick([box()], true)
    }
    assert.deepEqual(seen, [true, true, false])
  })

  test('entries that name no machine, or two, are told apart', () => {
    const r = reader(() => okResult(FULL))
    r.ssh.configure(parseSshHosts('box = a, typo = b, env-3 = c').hosts)
    assert.deepEqual(r.ssh.unmatched([box(), box({ id: 'env-2' }), box({ id: 'env-3', name: 'Lab' })]), ['box', 'typo'])
  })

  test('two machines of one name are linked by id only; unlinking drops what was read', async () => {
    const r = reader(() => okResult(FULL))
    const twins = [box(), box({ id: 'env-2' })]
    r.ssh.tick(twins, true)
    await flush()
    assert.deepEqual(r.calls, [])
    r.ssh.configure(parseSshHosts('ENV-2 = box').hosts)
    r.ssh.tick(twins, true)
    await flush()
    assert.ok(r.ssh.readingOf('env-2') && !r.ssh.readingOf('env-1'))
    r.ssh.configure(new Map())
    r.ssh.tick(twins, true)
    assert.equal(r.ssh.readingOf('env-2'), null)
  })

  test('a failure says why and waits longer each time; a refused key waits longest, until settings are saved', async () => {
    let result = failed('', { timedOut: true })
    const r = reader(() => result)
    const ticked = async (ms: number) => {
      r.time.advance(ms)
      r.ssh.tick([box()], true)
      await flush()
      return r.calls.length
    }
    assert.equal(await ticked(0), 1)
    assert.match(r.ssh.problemOf('env-1')!, /ssh timed out/)
    assert.equal(await ticked(SSH_RETRY_MS - 1), 1)
    result = failed('banner\r\nubuntu@box: Permission denied (publickey).\r\n')
    assert.equal(await ticked(1), 2)
    assert.equal(r.ssh.problemOf('env-1'), 'ubuntu@box: Permission denied (publickey).')
    assert.equal(await ticked(SSH_RETRY_MAX_MS - 1), 2)
    result = okResult(FULL)
    r.ssh.configure(parseSshHosts('Box = box').hosts)
    assert.equal(await ticked(0), 3)
    assert.equal(r.ssh.problemOf('env-1'), null)
  })

  test('an AMD GPU without amd-smi is said, with the rest still read', async () => {
    const r = reader(() => okResult(`FLEETMON-SSH-1\n${SPECS}\n@amdgpu-gpu\n\n@end\n`))
    r.ssh.tick([box()], true)
    await flush()
    assert.match(r.ssh.problemOf('env-1')!, /amd-smi/)
    assert.equal(r.ssh.readingOf('env-1')!.specs!.model, 'Example Inc. Tower 9')
  })
})

describe("this computer's ssh", () => {
  test('by full path; on Windows its own OpenSSH first', () => {
    assert.deepEqual(sshCandidates({ platform: 'linux', pathEnv: '/a:rel:/usr/bin' }).slice(0, 2), ['/a/ssh', '/usr/bin/ssh'])
    assert.equal(sshCandidates({ platform: 'win32', pathEnv: 'C:\\Git', systemRoot: 'D:\\Win' })[0], 'D:\\Win\\System32\\OpenSSH\\ssh.exe')
  })

  test("the key agent Orca's worker is not told of is found again", async () => {
    const run = async (platform: string, env: NodeJS.ProcessEnv, exists: (file: string) => boolean = () => false, session = '') => {
      const calls: { file: string | null; env: NodeJS.ProcessEnv }[] = []
      const createRunner = (file: () => string | null, options?: { env?: NodeJS.ProcessEnv }) => ({
        run: async () => {
          calls.push({ file: file(), env: options?.env ?? {} })
          return okResult(file()!.endsWith('launchctl') ? '/private/tmp/agent.sock\n' : file()!.endsWith('systemctl') ? session : FULL)
        },
        stop: () => {},
        running: () => 0
      })
      await createSshRunner({ platform, env, uid: 1000, exists, runnable: (file) => file === '/usr/bin/ssh' || file.endsWith('ssh.exe'), createRunner }).run('box', false)
      return calls[calls.length - 1]!
    }
    assert.equal((await run('darwin', { HOME: '/Users/t' })).env.SSH_AUTH_SOCK, '/private/tmp/agent.sock')
    assert.equal((await run('linux', {}, (file) => file === '/run/user/1000/keyring/ssh')).env.SSH_AUTH_SOCK, '/run/user/1000/keyring/ssh')
    assert.equal((await run('linux', {}, () => true, 'A=1\nSSH_AUTH_SOCK=/run/user/1000/gcr/ssh\n')).env.SSH_AUTH_SOCK, '/run/user/1000/gcr/ssh', 'the one the session uses, of several')
    assert.equal((await run('linux', { SSH_AUTH_SOCK: '/own' }, () => true)).env.SSH_AUTH_SOCK, '/own')
    assert.equal('SSH_AUTH_SOCK' in (await run('linux', {})).env, false)
    assert.equal((await run('win32', { SystemDrive: 'D:' })).env.ProgramData, 'D:\\ProgramData')
  })

  test('an agent ssh did not get in with is looked for afresh', async () => {
    let session = ''
    const used: (string | undefined)[] = []
    const createRunner = (file: () => string | null, options?: { env?: NodeJS.ProcessEnv }) => ({
      run: async () => {
        if (file()!.endsWith('systemctl')) return okResult(session)
        used.push(options?.env?.SSH_AUTH_SOCK)
        return used.length === 1 ? failed('Permission denied (publickey).') : okResult(FULL)
      },
      stop: () => {},
      running: () => 0
    })
    const ssh = createSshRunner({ platform: 'linux', env: {}, uid: 1000, exists: () => true, runnable: () => true, createRunner })
    await ssh.run('box', false)
    session = 'SSH_AUTH_SOCK=/run/user/1000/gcr/ssh\n'
    await ssh.run('box', false)
    session = ''
    await ssh.run('box', false)
    assert.deepEqual(used, ['/run/user/1000/ssh-agent.socket', '/run/user/1000/gcr/ssh', '/run/user/1000/gcr/ssh'], 'and one that worked is kept')
  })

  test('no ssh here is said, and nothing is run', async () => {
    const out = await createSshRunner({ platform: 'linux', env: {}, uid: null, runnable: () => false }).run('box', false)
    assert.match(out.spawnError!, /ssh/)
  })
})

describe('specs', () => {
  test("the parts, and what board makers leave blank", () => {
    assert.equal(parseOsRelease("NAME=x\nPRETTY_NAME='Example 2'\n"), 'Example 2')
    assert.equal(parseOsRelease('NAME=x\n'), null)
    assert.equal(modelName('Example Inc.\n', 'Example Inc. Tower\n'), 'Example Inc. Tower')
    assert.equal(modelName('To Be Filled By O.E.M.', 'System Product Name'), null)
    assert.equal(countCores(['0,4\n', '1,5\n', '0,4\n', '1,5\n']), 2)
    assert.equal(countCores([null, 'x']), null)
    assert.deepEqual([parseMaxFreq('5100000\n'), parseMaxFreq('fast')], [5_100, null])
    assert.equal(machineSpecs({ os: 'unknown' }), null)
  })

  test('each platform; a failing read is left out', async () => {
    const files: Record<string, string> = { '/etc/os-release': 'PRETTY_NAME="Example"\n', '/proc/device-tree/model': 'Example Pi\u0000' }
    const cpu = '/sys/devices/system/cpu'
    for (const n of [0, 1, 2, 3]) files[`${cpu}/cpu${n}/topology/thread_siblings_list`] = n < 2 ? '0-1\n' : '2-3\n'
    assert.deepEqual(await readSpecs('linux', { readFile: async (f) => files[f] ?? null, readDir: async () => ['cpu0', 'cpu1', 'cpu2', 'cpu3', 'cpufreq'] }), { os: 'Example', model: 'Example Pi', physicalCores: 2 })
    assert.deepEqual(await readSpecs('darwin', { exec: async (file) => ({ error: null, stdout: file.endsWith('sw_vers') ? '15.1\n' : 'Mac14,6\n12\n' }) }), { os: 'macOS 15.1', model: 'Mac14,6', physicalCores: 12 })
    assert.deepEqual(await readSpecs('win32', { osVersion: () => 'Windows 11 Pro' }), { os: 'Windows 11 Pro' })
    assert.equal(await readSpecs('win32', { osVersion: () => { throw new Error('x') } }), null)
    assert.equal(await readSpecs('freebsd'), null)
  })
})

describe('merged', () => {
  const NOW = 1_800_000_000_000
  const reading: SshReading = { at: NOW - 5_000, ...parseSshAnswer(FULL)! }
  const input = (over: Partial<MergeInput> = {}): MergeInput => ({ id: 'e', name: 'Box', kind: 'remote', now: NOW, status: 'online', lastSeenAt: NOW, latencyMs: 1, error: null, health: DEFAULT_HEALTH, ssh: { reading, problem: null, linked: true }, ...over })

  test('a basic machine gets its GPUs, their history point and what it is, and stays basic', () => {
    const state = mergeMachine(input())
    assert.deepEqual([state.tier, state.system!.gpu, state.system!.temp, state.host.cpuModel, state.host.release, state.specs!.os], ['basic', { percent: 12, ageMs: 5_000 }, { cpuC: null, gpuC: 50, ageMs: 5_000 }, 'Example CPU 8-Core', '6.1.0-test', 'Example Linux 1.0'])
    assert.equal(state.system!.devices!.length, 1)
  })

  test('an old reading of the GPUs goes, what the machine is stays; offline has neither GPUs nor the problem', () => {
    const old = mergeMachine(input({ now: NOW + 80_000, ssh: { reading, problem: 'why', linked: true } }))
    assert.deepEqual([old.system, old.specs!.os, old.sshProblem], [undefined, 'Example Linux 1.0', 'why'])
    const offline = mergeMachine(input({ status: 'offline', ssh: { reading, problem: 'why', linked: true } }))
    assert.deepEqual([offline.system, offline.sshProblem], [undefined, undefined])
  })
})

test('from the setting to the snapshot: a headless machine shows its GPU; with no setting ssh never runs', async () => {
  for (const linked of [true, false]) {
    const time = new FakeTime()
    const cli = new FakeCli(time, (args) => {
      if (args[0] === 'environment') return okResult(envelope({ environments: [{ id: 'env-a', name: 'Build Box', runtimeId: 'rt-a' }] }))
      if (args[0] === 'diagnostics') return okResult(diagnosticsFor({ collectedAt: time.now() }))
      // As Orca's headless server answers.
      return errorResult('runtime_error', 'Plugin service is not available on this runtime')
    })
    const aliases: string[] = []
    let monitor: FleetMonitor | null = null
    const mounted = await mountWorker(
      {
        default: async (orca) => {
          monitor = await startFleetMonitor(orca, {
            now: time.now, setInterval: time.setInterval, clearInterval: time.clearInterval, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
            sampler: { sample: () => { throw new Error('not sampled here') }, latest: () => null },
            resolveCli: () => ({ path: '/fake/orca', source: 'bundled', tried: [], error: null }),
            createRunner: () => ({ run: cli.run, stop: () => {} }),
            localName: () => 'desk', runId: () => 'cafe01', platform: 'linux',
            ssh: { run: async (alias) => (aliases.push(alias), okResult(FULL)), stop: () => {} }
          })
        },
        deactivate: async () => monitor?.stop()
      },
      { host: mockHost({ settings: linked ? { sshHosts: 'build box = gpu' } : {} }) }
    )
    await mounted.request('fleet.snapshot')
    for (let i = 0; i < 4; i += 1) {
      await flush()
      time.advance(1_000)
    }
    await flush()
    const box = ((await mounted.request('fleet.snapshot')) as FleetSnapshot).machines.find((m) => m.id === 'env-a')!
    assert.deepEqual([aliases, box.system?.devices?.[0]?.name, box.sshAdvised], linked ? [['gpu'], 'AMD Radeon Example', undefined] : [[], undefined, true], 'not linked: the panel says how')
    await (monitor as FleetMonitor | null)?.stop()
  }
})
