import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { parseProgramResumeReport } from './program-resume-report'
import { createProgramResumeScanner } from './program-resume-scanner'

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
