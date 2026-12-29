import { createHash, timingSafeEqual } from 'node:crypto'
import { isAbsolute } from 'node:path'

// 4x the spec's minimums (https://www.superlogical.com/rex/docs/build/program-resume#limits): room for
// long paths after base64's 4/3 growth, while bounding what the scanner buffers and a record stores.
export const PROGRAM_RESUME_MAX_BODY_LENGTH = 8192
const MAX_ARGUMENTS = 256
// https://www.superlogical.com/rex/docs/build/program-resume#time-key
const TIME_WINDOW_SECONDS = 60

type ProgramResumeCommand = { argv: string[]; cwd?: string }

/**
 * `ignored` must change nothing: its sender is unproven. `rejected` was proven but is unusable, so
 * its owner's older record is stale too.
 */
export type ProgramResumeReport =
  | { kind: 'ignored' }
  | { kind: 'rejected'; pid: number | null; time: number }
  | { kind: 'clear'; pid: number; time: number }
  | { kind: 'command'; pid: number; time: number; command: ProgramResumeCommand }

const MAC_SUFFIX_RE = /^(.*):mac=([0-9a-f]{64})$/s
const PAIR_RE = /^([a-z]+)=([A-Za-z0-9_.,+/=-]*)$/
const POSITIVE_INTEGER_RE = /^[1-9][0-9]*$/
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/
// oxlint-disable-next-line no-control-regex -- the spec refuses decoded C0/DEL/C1 controls
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function macMatches(signed: string, mac: string, token: string): boolean {
  const expected = createHash('sha256').update(`${signed}:${token}`, 'utf8').digest()
  return timingSafeEqual(expected, Buffer.from(mac, 'hex'))
}

function positiveInteger(value: string | undefined): number | null {
  const parsed = value !== undefined && POSITIVE_INTEGER_RE.test(value) ? Number(value) : Number.NaN
  return Number.isSafeInteger(parsed) ? parsed : null
}

function decodeText(encoded: string): string | null {
  const unpadded = encoded.replace(/=+$/, '')
  const padded = unpadded.length !== encoded.length
  if (
    !BASE64_RE.test(encoded) ||
    unpadded.length % 4 === 1 ||
    (padded && encoded.length % 4 !== 0)
  ) {
    return null
  }
  try {
    const text = utf8.decode(Buffer.from(unpadded, 'base64'))
    return CONTROL_RE.test(text) ? null : text
  } catch {
    return null
  }
}

/** On Windows only a drive path or UNC path: `\x`, `/x` and `C:x` depend on the current drive or folder. */
function isAbsolutePath(path: string): boolean {
  return process.platform === 'win32' ? /^([A-Za-z]:[/\\]|\\\\[^\\])/.test(path) : isAbsolute(path)
}

function isProgramName(name: string): boolean {
  return (
    isAbsolutePath(name) ||
    (!['', '.', '..'].includes(name) && !name.startsWith('-') && !/[/\\:]/.test(name))
  )
}

function parseCommandArguments(value: string): string[] | null {
  const encoded = value.split(',')
  if (encoded.length > MAX_ARGUMENTS) {
    return null
  }
  const argv: string[] = []
  for (const element of encoded) {
    const text = decodeText(element)
    if (text === null) {
      return null
    }
    argv.push(text)
  }
  if (!isProgramName(argv[0])) {
    return null
  }
  return argv
}

/** Judges the body between `OSC 7577;` and ST in the spec's order: mac, time, then grammar. */
export function parseProgramResumeReport(
  body: string,
  token: string,
  nowMs = Date.now()
): ProgramResumeReport {
  const [, signed, mac] = MAC_SUFFIX_RE.exec(body) ?? []
  if (signed === undefined || mac === undefined || !macMatches(signed, mac, token)) {
    return { kind: 'ignored' }
  }
  const pairs = new Map<string, string>()
  let malformed = false
  for (const raw of signed.split(':')) {
    const [, key, value] = PAIR_RE.exec(raw) ?? []
    if (key === undefined || value === undefined || key === 'mac' || pairs.has(key)) {
      malformed = true
      continue
    }
    pairs.set(key, value)
  }
  const time = positiveInteger(pairs.get('time'))
  if (time === null || Math.abs(nowMs / 1000 - time) > TIME_WINDOW_SECONDS) {
    return { kind: 'ignored' }
  }
  const pid = positiveInteger(pairs.get('pid'))
  const encodedCwd = pairs.get('cwd')
  const cwd = encodedCwd === undefined ? undefined : decodeText(encodedCwd)
  const clear = pairs.get('clear')
  // This revision defines no key a report can `need` beyond the ones handled here.
  const known = new Set(['pid', 'time', 'argv', 'cwd', 'clear', 'need', 'mac'])
  const unmetNeed =
    pairs
      .get('need')
      ?.split(',')
      .some((key) => !known.has(key)) ?? false
  if (
    malformed ||
    pid === null ||
    unmetNeed ||
    cwd === null ||
    (cwd !== undefined && !isAbsolutePath(cwd)) ||
    pairs.has('argv') === (clear !== undefined) ||
    (clear !== undefined && clear !== '1')
  ) {
    return { kind: 'rejected', pid, time }
  }
  if (clear !== undefined) {
    return { kind: 'clear', pid, time }
  }
  const argv = parseCommandArguments(pairs.get('argv') ?? '')
  return argv
    ? { kind: 'command', pid, time, command: { argv, ...(cwd ? { cwd } : {}) } }
    : { kind: 'rejected', pid, time }
}
