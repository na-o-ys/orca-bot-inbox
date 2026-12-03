import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/** A GUI app does not inherit the login shell's PATH, so the Orca CLI's own folders are added. */
const EXTRA_PATH = [
  '/Applications/Orca.app/Contents/Resources/bin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  join(process.env.HOME ?? '', '.local/bin')
]

const PATH = [...(process.env.PATH ?? '').split(delimiter), ...EXTRA_PATH].filter(Boolean).join(delimiter)

function which(command: string): string {
  return find(command) ?? command
}

/** Where a command is: a path as given when it exists, else the first PATH folder holding it. */
function find(command: string, path = PATH, exists: (file: string) => boolean = existsSync): string | undefined {
  if (command.includes('/')) return exists(command) ? command : undefined
  return path
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, command))
    .find((candidate) => exists(candidate))
}

/**
 * The Orca CLI: what Orca names in ORCA_CLI_COMMAND, else `orca`, else `orca-ide`, the name Orca
 * registers on Linux. Nothing found keeps `orca`, so the error names the usual command.
 */
export function orcaCommand(
  env: Record<string, string | undefined> = process.env,
  path = PATH,
  exists: (file: string) => boolean = existsSync
): string {
  const candidates = [env.ORCA_CLI_COMMAND?.trim(), 'orca', 'orca-ide'].filter((name): name is string => !!name)
  for (const name of candidates) {
    const found = find(name, path, exists)
    if (found) return found
  }
  return 'orca'
}

export class CommandError extends Error {}

/** Runs a CLI and rejects with its first stderr line, so the panel can say why. */
export function run(command: string, args: string[], input?: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      which(command),
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, PATH } },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout)
        const code = (error as NodeJS.ErrnoException).code
        const cause =
          code === 'ENOENT'
            ? `${command} is not installed or not on the PATH`
            : error.killed
              ? `${command} timed out after ${timeoutMs} ms`
              : (stderr
                  .trim()
                  .split('\n')
                  .find((line) => line.trim()) ?? error.message)
        reject(new CommandError(cause))
      }
    )
    if (input !== undefined) child.stdin?.end(input)
  })
}
