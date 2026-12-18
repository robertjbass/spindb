import { describe, it } from 'node:test'
import {
  isProcessAlive,
  isZombieProcess,
  isZombieStatus,
} from '../../core/process-liveness'
import { assert, assertEqual } from '../utils/assertions'

const ZOMBIE_STATUS =
  'Name:\tmariadbd\nUmask:\t0022\nState:\tZ (zombie)\nTgid:\t42\n'
const RUNNING_STATUS = 'Name:\tmariadbd\nState:\tS (sleeping)\nTgid:\t42\n'

describe('process liveness', () => {
  it('detects the zombie state in /proc status', () => {
    assert(isZombieStatus(ZOMBIE_STATUS), 'State: Z is a zombie')
    assert(!isZombieStatus(RUNNING_STATUS), 'State: S is not a zombie')
  })

  it('reads /proc only on Linux and fails open when unreadable', () => {
    const readStatus = () => ZOMBIE_STATUS
    assert(
      isZombieProcess(42, { platform: 'linux', readStatus }),
      'Linux zombie is detected',
    )
    assert(
      !isZombieProcess(42, { platform: 'darwin', readStatus }),
      'Non-Linux never reports a zombie',
    )
    assert(
      !isZombieProcess(42, { platform: 'linux', readStatus: () => null }),
      'Unreadable status is not a zombie',
    )
  })

  it('treats a signalable zombie as not alive', () => {
    // Our own PID always answers signal 0; the injected reader decides.
    assertEqual(
      isProcessAlive(process.pid, {
        platform: 'linux',
        readStatus: () => ZOMBIE_STATUS,
      }),
      false,
      'A zombie has exited',
    )
    assertEqual(
      isProcessAlive(process.pid, {
        platform: 'linux',
        readStatus: () => RUNNING_STATUS,
      }),
      true,
      'A sleeping process is alive',
    )
  })
})
