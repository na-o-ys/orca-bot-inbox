// Which file is the Orca CLI. A plugin worker does not get the ORCA_CLI_COMMAND Orca gives its
// agents, nor the login shell's PATH, so the CLI is looked for where Orca puts it before the PATH
// the app inherited. On Linux Orca names its CLI `orca-ide`, with a shim at
// ~/.config/orca/linux-orca-cli-shim/orca, because `/usr/bin/orca` is GNOME's Orca screen reader:
// that one must never run.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export type CliLookup = {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  home?: string
  exists?: (file: string) => boolean
}

/** Folders Orca installs or links its CLI into, looked at before the inherited PATH. */
function orcaFolders(platform: NodeJS.Platform, home: string): string[] {
  const shared = ['/usr/local/bin', join(home, '.local/bin')]
  if (platform === 'darwin')
    return [
      '/Applications/Orca.app/Contents/Resources/bin',
      join(home, 'Applications/Orca.app/Contents/Resources/bin'),
      '/opt/homebrew/bin',
      ...shared
    ]
  if (platform === 'linux') return [join(home, '.config/orca/linux-orca-cli-shim'), ...shared]
  return shared
}

/** The system's own `orca` on Linux is the screen reader; Orca never installs its CLI there. */
const SCREEN_READER = new Set(['/usr/bin/orca', '/bin/orca'])

/**
 * The Orca CLI as a path: ORCA_CLI_COMMAND when Orca set it, else `orca`, or on Linux `orca-ide`
 * then `orca`, each looked for in Orca's folders before the inherited PATH. Nothing found keeps
 * the bare name Orca uses on this platform, so the error names the usual command.
 */
export function orcaCommand({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync
}: CliLookup = {}): string {
  const linux = platform === 'linux'
  const dirs = [...orcaFolders(platform, home), ...(env.PATH ?? '').split(delimiter)].filter(Boolean)
  const usable = (file: string) => exists(file) && !(linux && SCREEN_READER.has(file))
  const names = [env.ORCA_CLI_COMMAND?.trim(), ...(linux ? ['orca-ide', 'orca'] : ['orca'])]
  for (const name of names) {
    if (!name) continue
    const found = name.includes('/') ? [name] : dirs.map((dir) => join(dir, name))
    const file = found.find(usable)
    if (file) return file
  }
  return linux ? 'orca-ide' : 'orca'
}
