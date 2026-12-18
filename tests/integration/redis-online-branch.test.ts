import { test } from 'node:test'
import { Engine } from '../../types'
import { TEST_PORTS } from './helpers'
import { runLiveBranchScenario } from './resp-online-branch'

test(
  'live Redis branch keeps the source serving and re-enables AOF on the branch',
  { skip: process.platform === 'win32', timeout: 180_000 },
  async () => {
    await runLiveBranchScenario({
      engine: Engine.Redis,
      version: process.env.SPINDB_TEST_REDIS_VERSION || '8',
      basePort: TEST_PORTS.redis.base,
      prefix: 'redis',
    })
  },
)
