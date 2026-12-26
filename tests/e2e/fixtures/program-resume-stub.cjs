// A program that speaks the Program Resume Protocol: node program-resume-stub.cjs <log> [args...].
// It reports the command that starts it again, logs each run, and sends clear on Ctrl-C.
const { createHash } = require('node:crypto')
const { appendFileSync } = require('node:fs')

const [log, ...args] = process.argv.slice(2)
const token = process.env.OSC7577_TOKEN ?? ''
const b64 = (text) => Buffer.from(text).toString('base64')

function report(rest) {
  const body = `pid=${process.pid}:time=${Math.floor(Date.now() / 1000)}:${rest}`
  const mac = createHash('sha256').update(`${body}:${token}`).digest('hex')
  process.stdout.write(`\x1b]7577;${body}:mac=${mac}\x1b\\`)
}

appendFileSync(log, `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), args, token })}\n`)
const argv = [process.execPath, __filename, log, ...args].map(b64).join(',')
// Windows cannot read another process's folder, so the program names it.
report(`argv=${argv}${process.platform === 'win32' ? `:cwd=${b64(process.cwd())}` : ''}`)
console.log('stub running')
process.on('SIGINT', () => {
  report('clear=1')
  process.exit(0)
})
setInterval(() => {}, 1000)
