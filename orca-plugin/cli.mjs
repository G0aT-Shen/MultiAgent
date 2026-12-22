import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const execute = promisify(execFile)
const cli = ['/Applications/Orca.app/Contents/Resources/bin/orca',
  join(homedir(), 'Applications/Orca.app/Contents/Resources/bin/orca')].find(p => existsSync(p)) || 'orca'

// Never interpolate a shell command or expose raw process errors containing the prompt.
export async function call(...args) {
  let stdout
  try {
    const result = await execute(cli, [...args, '--environment', 'local', '--json'], {
      cwd: homedir(), timeout: 45000, maxBuffer: 2 * 1024 * 1024
    })
    stdout = result.stdout
  } catch (err) {
    // agent wait also returns a JSON result on timeout (2) and unproven (1).
    stdout = err.stdout
  }
  let payload
  try { payload = JSON.parse(stdout) } catch { throw new Error('Orca CLI 暂未返回有效回执。') }
  if (!payload.ok || !payload.result) {
    throw new Error('Orca ' + args[0] + ' ' + args[1] + ' · ' + (payload.error?.code || '未成功'))
  }
  return payload.result
}
