import { test } from 'node:test'
import { Engine } from '../../types'
import { TEST_PORTS } from './helpers'
import { runLiveBranchScenario } from './resp-online-branch'

test(
  'live Valkey branch keeps the source serving and re-enables AOF on the branch',
  { skip: process.platform === 'win32', timeout: 180_000 },
  async () => {
    await runLiveBranchScenario({
      engine: Engine.Valkey,
      version: process.env.SPINDB_TEST_VALKEY_VERSION || '9',
      basePort: TEST_PORTS.valkey.base,
      prefix: 'valkey',
    })
  },
)
