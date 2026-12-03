import { assert, test } from 'orca/testing'
import { orcaCommand } from './orca-cli.ts'

const files = (list: string[]) => (file: string) => list.includes(file)
const HOME = '/home/me'

test('ORCA_CLI_COMMAND wins when Orca set it and it exists', () => {
  const env = { ORCA_CLI_COMMAND: '/opt/orca/bin/orca', PATH: '/a' }
  assert.equal(
    orcaCommand({ platform: 'darwin', env, home: HOME, exists: files([env.ORCA_CLI_COMMAND, '/a/orca']) }),
    env.ORCA_CLI_COMMAND
  )
  assert.equal(
    orcaCommand({
      platform: 'darwin',
      env: { ORCA_CLI_COMMAND: '/gone/orca', PATH: '/a' },
      home: HOME,
      exists: files(['/a/orca'])
    }),
    '/a/orca'
  )
})

test("on a Mac, Orca's app folder comes before the PATH the app inherited", () => {
  const app = '/Applications/Orca.app/Contents/Resources/bin/orca'
  assert.equal(
    orcaCommand({ platform: 'darwin', env: { PATH: '/a' }, home: HOME, exists: files(['/a/orca', app]) }),
    app
  )
  assert.equal(
    orcaCommand({ platform: 'darwin', env: { PATH: '/a' }, home: HOME, exists: files(['/a/orca']) }),
    '/a/orca'
  )
  assert.equal(orcaCommand({ platform: 'darwin', env: {}, home: HOME, exists: files([]) }), 'orca')
})

test("on Linux, GNOME's /usr/bin/orca screen reader never runs: orca-ide, then the shim or another orca", () => {
  const shim = `${HOME}/.config/orca/linux-orca-cli-shim/orca`
  const env = { PATH: '/usr/bin:/bin' }
  const linux = (list: string[]) => orcaCommand({ platform: 'linux', env, home: HOME, exists: files(list) })
  // as on Ubuntu (Issue #4): the screen reader first on the PATH, Orca's CLI in its own folders
  assert.equal(linux(['/usr/bin/orca', shim, `${HOME}/.local/bin/orca`]), shim)
  assert.equal(
    linux(['/usr/bin/orca', `${HOME}/.local/bin/orca-ide`, `${HOME}/.local/bin/orca`]),
    `${HOME}/.local/bin/orca-ide`
  )
  assert.equal(linux(['/usr/bin/orca', '/usr/bin/orca-ide']), '/usr/bin/orca-ide')
  assert.equal(linux(['/usr/bin/orca', `${HOME}/.local/bin/orca`]), `${HOME}/.local/bin/orca`)
  // only the screen reader: the bare name the error should name, never `orca`
  assert.equal(linux(['/usr/bin/orca', '/bin/orca']), 'orca-ide')
  assert.equal(
    orcaCommand({
      platform: 'linux',
      env: { ...env, ORCA_CLI_COMMAND: 'orca-ide' },
      home: HOME,
      exists: files(['/usr/bin/orca-ide'])
    }),
    '/usr/bin/orca-ide'
  )
})
