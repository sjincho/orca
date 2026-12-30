import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  chooseProgramResumeRecord,
  ProgramResumeHost,
  quotedWindowsCommand,
  typedCommand
} from './program-resume-host'
import { parseProgramResumeReport } from './program-resume-report'
import { createProgramResumeScanner } from './program-resume-scanner'
import { ProgramResumeStore } from './program-resume-store'

// Token, time and macs are the test vectors published with the Program Resume Protocol.
const TOKEN = 'dummy-token-replace-me'
const TIME = 1795543200
const NOW = TIME * 1000
const NVIM =
  'pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt'
const NVIM_MAC = '9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b'

const sign = (body: string) =>
  `${body}:mac=${createHash('sha256').update(`${body}:${TOKEN}`).digest('hex')}`
const parse = (body: string, now = NOW) => parseProgramResumeReport(body, TOKEN, now)
const b64 = (text: string | Buffer) => Buffer.from(text).toString('base64')

describe('program resume reports', () => {
  it('accepts the published vectors', () => {
    expect(parse(`${NVIM}:mac=${NVIM_MAC}`)).toEqual({
      kind: 'command',
      pid: 74877,
      time: TIME,
      command: { argv: ['nvim', '-S', '/home/user/.local/state/nvim/sessions/8f2c1d.vim'] }
    })
    expect(
      parse(
        'pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93'
      )
    ).toEqual({ kind: 'clear', pid: 74877, time: TIME })
  })

  it('accepts a need for any key it implements', () => {
    expect(parse(sign(`pid=7:time=${TIME}:argv=${b64('ls')}:need=cwd,mac`)).kind).toBe('command')
  })

  it('ignores a report nobody proved: it must not even remove a record', () => {
    expect(parse(NVIM)).toEqual({ kind: 'ignored' })
    expect(parse(`${NVIM}:mac=${NVIM_MAC.replace('9', '8')}`)).toEqual({ kind: 'ignored' })
    expect(parse(`${NVIM.replace('74877', '74878')}:mac=${NVIM_MAC}`)).toEqual({ kind: 'ignored' })
    expect(parse(`${NVIM}:mac=${NVIM_MAC}`, NOW + 61_000)).toEqual({ kind: 'ignored' })
    expect(parse(sign('pid=1:argv=bHM='))).toEqual({ kind: 'ignored' })
  })

  it.each([
    ['a relative program', `argv=${b64('./evil')}`],
    ['an option as the program', `argv=${b64('-c')}`],
    ['an empty program', 'argv='],
    ['a newline, which would add an argument', `argv=${b64('ls')},${b64('a\nb')}`],
    ['a C1 control', `argv=${b64('ls')},${b64('\u009b31m')}`],
    ['broken UTF-8', `argv=${b64('ls')},${b64(Buffer.from([0xff]))}`],
    ['wrong base64 padding', 'argv=bHM=='],
    ['a relative folder', `argv=${b64('ls')}:cwd=${b64('src')}`],
    ['argv together with clear', `argv=${b64('ls')}:clear=1`],
    ['neither argv nor clear', 'x=1'],
    ['a repeated key', `argv=${b64('ls')}:argv=${b64('rm')}`],
    ['an unmet need', `argv=${b64('ls')}:need=env`],
    ['clear with a malformed folder', `clear=1:cwd=${b64('src')}`]
  ])('rejects %s, naming the owner whose record is now stale', (_name, rest) => {
    expect(parse(sign(`pid=7:time=${TIME}:${rest}`))).toEqual({
      kind: 'rejected',
      pid: 7,
      time: TIME
    })
  })
})

it('finds a report however the PTY split it, and never one that was cut short', () => {
  const frame = '\x1b]7577;a=1\x1b\\'
  const stream = `text${frame}more\x1b]7577;b=2\x07`
  for (let cut = 0; cut <= stream.length; cut += 1) {
    const scan = createProgramResumeScanner()
    expect([...scan(stream.slice(0, cut)), ...scan(stream.slice(cut))]).toEqual(['a=1', 'b=2'])
  }
  const scan = createProgramResumeScanner()
  expect(scan(`\x1b]7577;lost\x18${frame}`)).toEqual(['a=1'])
  expect(scan(`\x1b]7577;${'x'.repeat(8193)}\x07`)).toEqual([])
  expect(scan(`\x1b]7577;${'x'.repeat(9000)}`)).toEqual([])
  expect(scan(`${'x'.repeat(9000)}\x07${frame}`)).toEqual(['a=1'])
})

it('prefers an ancestor over its descendant, then the latest report', () => {
  const record = (pid: number, ancestors: number[]) => ({
    pid,
    ancestors,
    argv: [`p${pid}`],
    cwdRequired: false
  })
  expect(chooseProgramResumeRecord([record(10, [1]), record(11, [10, 1])])?.pid).toBe(10)
  expect(chooseProgramResumeRecord([record(10, [1]), record(12, [1])])?.pid).toBe(12)
})

it('types a command only when every shell reads it as plain words', () => {
  const type = (...argv: string[]) =>
    typedCommand({ pid: 1, ancestors: [], argv, cwdRequired: false }, 'linux')
  expect(type('agent', '--resume', '405274a2-07ba')).toBe('agent --resume 405274a2-07ba')
  expect(type('/usr/bin/nvim', '-S', '--x=/a/b.vim')).toBe('/usr/bin/nvim -S --x=/a/b.vim')
  for (const arg of [
    '',
    'a b',
    "it's",
    '$(id)',
    '`id`',
    'a;b',
    '*',
    '~',
    '=ls',
    '!!',
    '#x',
    '\\',
    '한글'
  ]) {
    expect(type('ls', arg)).toBeUndefined()
  }
  expect(type('A=1', 'ls')).toBeUndefined()

  const win = (...argv: string[]) =>
    typedCommand({ pid: 1, ancestors: [], argv, cwdRequired: false }, 'win32')
  expect(win('pi', '--resume', '405274a2-07ba')).toBe('pi --resume 405274a2-07ba')
  expect(win('C:/tools/pi.cmd', '-S', 'C:/a/b.vim')).toBe('C:/tools/pi.cmd -S C:/a/b.vim')
  // PowerShell arrays, splatting and flag splitting, cmd variables, bash escapes.
  for (const arg of ['a,b', '@x', '-a.b', '--x=1', '--', '%PATH%', 'C:\\a', '^&', '!x']) {
    expect(win('pi', arg)).toBeUndefined()
  }
})

// Each line was run in cmd, Windows PowerShell 5.1 and Git Bash, which handed node exactly these args.
it('quotes a Windows command for the pane shell, or refuses what PowerShell 5.1 mangles', () => {
  const quote = (shell: 'posix' | 'powershell' | 'cmd' | undefined, ...args: string[]) =>
    quotedWindowsCommand(
      { pid: 1, ancestors: [], argv: ['C:\\t\\node.exe', ...args], cwdRequired: false },
      shell
    )
  expect(quote('powershell', 'two words', "it's")).toBe("& 'C:\\t\\node.exe' 'two words' 'it''s'")
  expect(quote('cmd', 'a"b', '%PATH%', '')).toBe('"C:\\t\\node.exe" "a""b" ^%"PATH"^% ""')
  expect(quote('posix', '$(id)')).toBe("'C:/t/node.exe' '$(id)'")
  for (const arg of ['', 'a"b', 'C:\\a b\\', 'x&y', 'a|b', '%PATH%']) {
    expect(quote('powershell', arg)).toBeUndefined()
  }
  expect(quote(undefined, 'x')).toBeUndefined()
})

describe('stored commands', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "orca program'resume-"))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it.skipIf(process.platform === 'win32')(
    'hands every argument to the program unchanged, never to a shell',
    async () => {
      const args = [
        '',
        ' a  b ',
        "it's",
        '$(touch pwned)',
        '`id`; echo x',
        '\\n\\',
        '*',
        '한글',
        ''
      ]
      const store = new ProgramResumeStore(dir)
      const line = await store.stageCommand('repo::/w@@1', {
        pid: 1,
        ancestors: [],
        argv: [
          process.execPath,
          '-e',
          'console.log(JSON.stringify(process.argv.slice(1)))',
          '--',
          ...args
        ],
        cwd: dir,
        cwdRequired: true
      })
      const output = execFileSync('/bin/sh', ['-c', line], { cwd: '/', encoding: 'utf8' })
      expect(JSON.parse(output)).toEqual(args)
      expect(readdirSync(dir)).toEqual(['run.sh'])
    }
  )

  it.skipIf(process.platform === 'win32')(
    'hides records from other users and never runs one stored by another user',
    async () => {
      const store = new ProgramResumeStore(dir)
      store.write('pane', [{ pid: 1, ancestors: [], argv: ['ls'], cwdRequired: false }])
      expect(await store.read('pane')).toHaveLength(1)
      const file = join(dir, readdirSync(dir)[0])
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      writeFileSync(file, readFileSync(file, 'utf8').replace(/"uid":\d+/, '"uid":4294967294'))
      expect(await store.read('pane')).toEqual([])
    }
  )

  it('starts a plain shell when the folder the program named is gone or is now a file', async () => {
    const folder = join(dir, 'folder')
    writeFileSync(folder, '')
    for (const cwd of [folder, join(dir, 'gone')]) {
      const records = [{ pid: 1, ancestors: [], argv: ['ls'], cwd, cwdRequired: true }]
      const store = new ProgramResumeStore(dir)
      store.write(cwd, records)
      expect(await store.read(cwd)).toEqual(records)
      const { opts } = await new ProgramResumeHost(dir).beginStart({
        sessionId: cwd,
        programResume: 'restore'
      })
      expect(opts).toEqual({
        sessionId: cwd,
        programResume: 'restore',
        env: { OSC7577_TOKEN: expect.stringMatching(/^[\w-]{32}$/) }
      })
    }
  })
})
