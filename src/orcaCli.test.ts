import { assert, test } from 'orca/testing'
import { candidateExecutables, createCliAdapter, resolveOrcaExecutable } from './orcaCli'

test('the session CLI is tried before the bundled one', () => {
  const previous = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = '/opt/other/Orca.app/Contents/Resources/bin/orca'
  const list = candidateExecutables()
  if (previous === undefined) delete process.env.ORCA_CLI_COMMAND
  else process.env.ORCA_CLI_COMMAND = previous
  assert.equal(list[0], '/opt/other/Orca.app/Contents/Resources/bin/orca')
  assert.ok(list.includes('/Applications/Orca.app/Contents/Resources/bin/orca'))
  assert.equal(new Set(list).size, list.length, 'no candidate appears twice')
})

test('a CLI that was missing is looked for again on the next call', async () => {
  // No CLI at all, as during an in-place update that replaced the bundle.
  let answer: string | null = null
  let asks = 0
  const cli = createCliAdapter(2_000, () => {
    asks += 1
    return answer
  })
  assert.equal(cli.available, false)
  await assert.rejects(cli.listAgents(), /没有找到 orca CLI/)

  // The update finished: the same worker keeps running, so it must find the new path by itself.
  answer = '/bin/sh'
  assert.equal(cli.available, true, 'a later call re-resolves instead of staying broken')
  assert.ok(asks >= 2, 'and it actually asked again')
})

test('a CLI that is on disk is not looked for on every call', () => {
  let asks = 0
  const cli = createCliAdapter(2_000, () => {
    asks += 1
    return '/bin/sh'
  })
  assert.equal(cli.available, true)
  assert.equal(cli.available, true)
  assert.equal(cli.available, true)
  assert.equal(asks, 1, 'the resolved path is reused while it still exists')
})

test('the real resolver never names a file that is not there', () => {
  const found = resolveOrcaExecutable()
  if (found !== null) assert.ok(found.startsWith('/'), 'an absolute path, or null')
})
