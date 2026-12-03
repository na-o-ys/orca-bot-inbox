import { assert, test } from 'orca/testing'
import { orcaCommand } from './exec.ts'

test('the Orca CLI is ORCA_CLI_COMMAND, else orca, else orca-ide', () => {
  const files = (list: string[]) => (file: string) => list.includes(file)
  const path = '/a:/b'
  assert.equal(
    orcaCommand({ ORCA_CLI_COMMAND: '/opt/orca/bin/orca' }, path, files(['/opt/orca/bin/orca', '/a/orca'])),
    '/opt/orca/bin/orca'
  )
  assert.equal(orcaCommand({ ORCA_CLI_COMMAND: 'orca-ide' }, path, files(['/a/orca', '/b/orca-ide'])), '/b/orca-ide')
  assert.equal(orcaCommand({ ORCA_CLI_COMMAND: '/gone/orca' }, path, files(['/b/orca'])), '/b/orca')
  assert.equal(orcaCommand({}, path, files(['/a/orca-ide', '/b/orca'])), '/b/orca')
  assert.equal(orcaCommand({}, path, files(['/b/orca-ide'])), '/b/orca-ide')
  assert.equal(orcaCommand({}, path, files([])), 'orca')
})
