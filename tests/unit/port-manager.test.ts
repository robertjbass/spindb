import { describe, it } from 'node:test'
import { Server } from 'node:net'
import { PortManager, resolvePreferredPort } from '../../core/port-manager'
import { getEngineDefaults } from '../../config/engine-defaults'
import { Engine } from '../../types'
import { assert, assertEqual } from '../utils/assertions'

describe('PortManager', () => {
  describe('isPortAvailable', () => {
    it('should return true for available port', async () => {
      const portManager = new PortManager()
      // Port 59999 is unlikely to be in use
      const available = await portManager.isPortAvailable(59999)
      assert(typeof available === 'boolean', 'Should return a boolean')
    })

    it('should return false for a port the system refuses', async (t) => {
      t.mock.method(Server.prototype, 'listen', function (this: Server) {
        const error = Object.assign(new Error('listen EACCES'), {
          code: 'EACCES',
        })
        process.nextTick(() => this.emit('error', error))
        return this
      })
      assertEqual(
        await new PortManager().isPortAvailable(59999),
        false,
        'A refused port is not available',
      )
    })
  })

  describe('findAvailablePort', () => {
    it('should return port with isDefault property', async () => {
      const portManager = new PortManager()
      const result = await portManager.findAvailablePort({
        preferredPort: 59990,
        portRange: { start: 59990, end: 59999 },
      })

      assert(typeof result.port === 'number', 'Should return port number')
      assert(
        typeof result.isDefault === 'boolean',
        'Should return isDefault flag',
      )
      assert(result.port >= 59990, 'Port should be in range')
      assert(result.port <= 59999, 'Port should be in range')
    })

    it('should throw error when no ports available in range', async () => {
      const portManager = new PortManager()
      // Create a mock that always returns false (all ports in use)
      const originalIsPortAvailable =
        portManager.isPortAvailable.bind(portManager)
      portManager.isPortAvailable = async () => {
        return false
      }

      try {
        await portManager.findAvailablePort({
          preferredPort: 59990,
          portRange: { start: 59990, end: 59992 },
        })
        assert(false, 'Should have thrown an error')
      } catch (error) {
        assert(error instanceof Error, 'Should throw Error')
        assert(
          error.message.includes('No available ports'),
          `Error message should mention no available ports: ${error.message}`,
        )
        assert(
          error.message.includes('59990-59992'),
          `Error message should include port range: ${error.message}`,
        )
      } finally {
        portManager.isPortAvailable = originalIsPortAvailable
      }
    })

    it('should skip preferred port if already tried', async () => {
      const portManager = new PortManager()
      const triedPorts: number[] = []
      const originalIsPortAvailable =
        portManager.isPortAvailable.bind(portManager)

      portManager.isPortAvailable = async (port: number) => {
        triedPorts.push(port)
        // First call (preferred) returns false, subsequent return true
        return port !== 59990
      }

      try {
        const result = await portManager.findAvailablePort({
          preferredPort: 59990,
          portRange: { start: 59990, end: 59995 },
        })

        assert(
          result.port !== 59990,
          'Should not return the unavailable preferred port',
        )
        assert(result.isDefault === false, 'Should not be marked as default')
        // Should try preferred once, then scan range (skipping preferred)
        assertEqual(triedPorts[0], 59990, 'Should try preferred port first')
        assert(
          !triedPorts.slice(1).includes(59990),
          'Should not retry preferred port in scan',
        )
      } finally {
        portManager.isPortAvailable = originalIsPortAvailable
      }
    })
  })

  describe('getPortUser', () => {
    it('should return null for unused port', async () => {
      const portManager = new PortManager()
      // Port 59998 is unlikely to be in use
      const user = await portManager.getPortUser(59998)
      // If nothing is using it, lsof returns nothing
      assert(
        user === null || typeof user === 'string',
        'Should return null or string',
      )
    })

    it('should handle lsof errors gracefully', async () => {
      const portManager = new PortManager()
      // Invalid port should not crash
      const user = await portManager.getPortUser(-1)
      // May return null or empty string depending on lsof behavior
      assert(
        user === null || user === '',
        `Should return null or empty string for invalid port, got: "${user}"`,
      )
    })
  })

  describe('getContainerPorts', () => {
    it('should return array of ports', async () => {
      const portManager = new PortManager()
      const ports = await portManager.getContainerPorts()

      assert(Array.isArray(ports), 'Should return an array')
      for (const port of ports) {
        assert(typeof port === 'number', 'Each port should be a number')
        // Port 0 is valid for file-based databases like SQLite (no server)
        assert(port >= 0, 'Port should be non-negative')
      }
    })

    it('should return empty array if containers directory does not exist', async () => {
      // This tests the existsSync check at the start
      const portManager = new PortManager()
      const ports = await portManager.getContainerPorts()
      assert(Array.isArray(ports), 'Should return an array even if empty')
    })
  })

  describe('findAvailablePortExcludingContainers', () => {
    it('should skip ports used by containers', async () => {
      const portManager = new PortManager()
      const originalGetContainerPorts =
        portManager.getContainerPorts.bind(portManager)
      const originalIsPortAvailable =
        portManager.isPortAvailable.bind(portManager)

      // Mock container ports
      portManager.getContainerPorts = async () => [59990, 59991]

      const triedPorts: number[] = []
      portManager.isPortAvailable = async (port: number) => {
        triedPorts.push(port)
        return true
      }

      try {
        const result = await portManager.findAvailablePortExcludingContainers({
          preferredPort: 59990,
          portRange: { start: 59990, end: 59995 },
        })

        // Should skip 59990 and 59991 (used by containers)
        assert(
          result.port !== 59990 && result.port !== 59991,
          'Should not return ports used by containers',
        )
        assert(
          !triedPorts.includes(59990) || triedPorts.indexOf(59990) === 0,
          'Should check preferred port first',
        )
      } finally {
        portManager.getContainerPorts = originalGetContainerPorts
        portManager.isPortAvailable = originalIsPortAvailable
      }
    })

    it('should throw error when all ports in range are used', async () => {
      const portManager = new PortManager()
      const originalGetContainerPorts =
        portManager.getContainerPorts.bind(portManager)
      const originalIsPortAvailable =
        portManager.isPortAvailable.bind(portManager)

      // All ports used by containers
      portManager.getContainerPorts = async () => [59990, 59991, 59992]
      portManager.isPortAvailable = async () => true // Would be available, but blocked by containers

      try {
        await portManager.findAvailablePortExcludingContainers({
          preferredPort: 59990,
          portRange: { start: 59990, end: 59992 },
        })
        assert(false, 'Should have thrown an error')
      } catch (error) {
        assert(error instanceof Error, 'Should throw Error')
        assert(
          error.message.includes('No available ports'),
          `Error should mention no available ports: ${error.message}`,
        )
      } finally {
        portManager.getContainerPorts = originalGetContainerPorts
        portManager.isPortAvailable = originalIsPortAvailable
      }
    })

    it('should skip ports in excludePorts even when otherwise free', async () => {
      const portManager = new PortManager()
      const originalGetContainerPorts =
        portManager.getContainerPorts.bind(portManager)
      const originalIsPortAvailable =
        portManager.isPortAvailable.bind(portManager)

      // No running containers, and every port is bindable...
      portManager.getContainerPorts = async () => []
      portManager.isPortAvailable = async () => true

      try {
        // ...but the source's port (59990) is explicitly excluded. This is the
        // branch/clone case: the source is briefly stopped to snapshot it, so
        // its port looks free - it must still not be reassigned to the copy,
        // which would then fail to start once the source restarts.
        const result = await portManager.findAvailablePortExcludingContainers({
          preferredPort: 59990,
          portRange: { start: 59990, end: 59995 },
          excludePorts: [59990],
        })

        assert(
          result.port !== 59990,
          'Should not return an excluded port even when it is free',
        )
        assertEqual(result.port, 59991, 'Should fall through to the next port')
      } finally {
        portManager.getContainerPorts = originalGetContainerPorts
        portManager.isPortAvailable = originalIsPortAvailable
      }
    })
  })
})

describe('Port Error Messages', () => {
  it('should provide actionable error message with port range', async () => {
    const portManager = new PortManager()
    const originalIsPortAvailable =
      portManager.isPortAvailable.bind(portManager)
    portManager.isPortAvailable = async () => false

    let threw = false
    let caughtError: Error | null = null

    try {
      await portManager.findAvailablePort({
        portRange: { start: 5432, end: 5440 },
      })
    } catch (error) {
      threw = true
      caughtError = error as Error
    } finally {
      portManager.isPortAvailable = originalIsPortAvailable
    }

    assert(threw, 'findAvailablePort should throw when no ports available')
    assert(caughtError instanceof Error, 'Should throw Error')
    assert(
      caughtError!.message.includes('5432-5440'),
      'Error should include the specific port range tried',
    )
  })
})

describe('resolvePreferredPort', () => {
  it('uses the engine range start, never 5432, when only a range is given', () => {
    // Regression: a MySQL branch without --port was assigned 5432.
    const { portRange } = getEngineDefaults(Engine.MySQL)
    assertEqual(
      resolvePreferredPort({ portRange }),
      3306,
      'MySQL should prefer 3306',
    )
  })

  it('keeps an explicit preferred port', () => {
    assertEqual(
      resolvePreferredPort({
        preferredPort: 3310,
        portRange: { start: 3306, end: 3400 },
      }),
      3310,
      'Explicit preferred port wins',
    )
  })

  it('every server engine prefers a port inside its own range', () => {
    for (const engine of Object.values(Engine)) {
      const { defaultPort, portRange } = getEngineDefaults(engine)
      if (defaultPort === 0) continue
      const port = resolvePreferredPort({ portRange })
      assert(
        port >= portRange.start && port <= portRange.end,
        `${engine} preferred ${port} outside ${portRange.start}-${portRange.end}`,
      )
    }
  })
})
