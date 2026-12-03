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

test('on Linux, the name orca is never looked up: orca-ide, then the shim by its full path', () => {
  const shim = `${HOME}/.config/orca/linux-orca-cli-shim/orca`
  const env = { PATH: '/usr/bin:/bin:/run/current-system/sw/bin' }
  const linux = (list: string[], extra: Record<string, string> = {}) =>
    orcaCommand({ platform: 'linux', env: { ...env, ...extra }, home: HOME, exists: files(list) })
  // the screen reader on the PATH (Ubuntu, NixOS) is never picked up, nor any other orca there
  assert.equal(linux(['/usr/bin/orca', '/run/current-system/sw/bin/orca']), 'orca-ide')
  assert.equal(linux(['/usr/bin/orca', `${HOME}/.local/bin/orca`]), 'orca-ide')
  // orca-ide in Orca's folders, then on the PATH, before the shim
  assert.equal(linux(['/usr/bin/orca', shim, `${HOME}/.local/bin/orca-ide`]), `${HOME}/.local/bin/orca-ide`)
  assert.equal(linux(['/opt/Orca/orca-ide', '/usr/bin/orca-ide']), '/opt/Orca/orca-ide')
  assert.equal(linux(['/usr/bin/orca', shim, '/usr/bin/orca-ide']), '/usr/bin/orca-ide')
  // no orca-ide: Orca's shim, under ORCA_USER_DATA_PATH when Orca passes it
  assert.equal(linux(['/usr/bin/orca', shim]), shim)
  assert.equal(
    linux(['/usr/bin/orca', shim, '/data/orca/linux-orca-cli-shim/orca'], { ORCA_USER_DATA_PATH: '/data/orca' }),
    '/data/orca/linux-orca-cli-shim/orca'
  )
  assert.equal(linux([shim], { ORCA_USER_DATA_PATH: '/data/orca' }), 'orca-ide')
  // ORCA_CLI_COMMAND still wins when it exists
  assert.equal(linux([shim, '/srv/orca/bin/orca'], { ORCA_CLI_COMMAND: '/srv/orca/bin/orca' }), '/srv/orca/bin/orca')
})
