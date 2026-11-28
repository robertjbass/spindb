import { Command } from 'commander'
import chalk from 'chalk'
import { containerManager } from '../../core/container-manager'
import { processManager } from '../../core/process-manager'
import { getEngine } from '../../engines'
import { promptContainerSelect } from '../ui/prompts'
import { createSpinner } from '../ui/spinner'
import { uiSuccess, uiError, uiWarning } from '../ui/theme'
import { Engine, isRemoteContainer } from '../../types'
import { StopRefusedError } from '../../core/error-handler'

export const stopCommand = new Command('stop')
  .description('Stop a container')
  .argument('[name]', 'Container name')
  .option('-a, --all', 'Stop all running containers')
  .option('-j, --json', 'Output result as JSON')
  .action(
    async (
      name: string | undefined,
      options: { all?: boolean; json?: boolean },
    ) => {
      try {
        if (options.all) {
          const containers = await containerManager.list()
          const running = containers.filter((c) => c.status === 'running')

          if (running.length === 0) {
            if (options.json) {
              console.log(
                JSON.stringify({ error: 'No running containers found' }),
              )
              process.exit(1)
            }
            console.log(uiWarning('No running containers found'))
            return
          }

          const stoppedNames: string[] = []
          const failedNames: string[] = []

          for (const container of running) {
            const spinner = options.json
              ? null
              : createSpinner(`Stopping ${container.name}...`)
            spinner?.start()

            const engine = getEngine(container.engine)

            // For PostgreSQL, check if engine binary is installed
            let usedFallback = false
            let stopFailed = false
            if (container.engine === Engine.PostgreSQL) {
              const isInstalled = await engine.isBinaryInstalled(
                container.version,
              )
              if (!isInstalled) {
                if (spinner) {
                  spinner.text = `Stopping ${container.name} (engine missing, using fallback)...`
                }
                const killed = await processManager.killProcess(
                  container.name,
                  {
                    engine: container.engine,
                  },
                )
                if (!killed) {
                  spinner?.fail(`Failed to stop "${container.name}"`)
                  if (!options.json) {
                    console.log(
                      chalk.gray(
                        `  The PostgreSQL ${container.version} engine is not installed.`,
                      ),
                    )
                    console.log(
                      chalk.gray(
                        `  Run "spindb engines download postgresql ${container.version.split('.')[0]}" to reinstall.`,
                      ),
                    )
                  }
                  failedNames.push(container.name)
                  stopFailed = true
                } else {
                  usedFallback = true
                }
              }
            }

            if (stopFailed) {
              continue
            }

            if (!usedFallback) {
              try {
                await engine.stop(container)
              } catch (error) {
                if (!(error instanceof StopRefusedError)) throw error
                // Left running on purpose: report it and stop the rest.
                spinner?.fail(`Failed to stop "${container.name}"`)
                if (!options.json) console.log(chalk.gray(`  ${error.message}`))
                failedNames.push(container.name)
                continue
              }
            }

            await containerManager.updateConfig(container.name, {
              status: 'stopped',
            })

            spinner?.succeed(`Stopped "${container.name}"`)
            stoppedNames.push(container.name)
          }

          if (options.json) {
            console.log(
              JSON.stringify({
                success: failedNames.length === 0,
                stopped: stoppedNames,
                failed: failedNames,
                count: stoppedNames.length,
              }),
            )
          } else {
            console.log(
              uiSuccess(`Stopped ${stoppedNames.length} container(s)`),
            )
            if (failedNames.length > 0) {
              console.log(chalk.red(`  Not stopped: ${failedNames.join(', ')}`))
            }
          }
          if (failedNames.length > 0) process.exitCode = 1
          return
        }

        let containerName = name

        if (!containerName) {
          // JSON mode requires container name argument
          if (options.json) {
            console.log(JSON.stringify({ error: 'Container name is required' }))
            process.exit(1)
          }

          const containers = await containerManager.list()
          const running = containers.filter((c) => c.status === 'running')

          if (running.length === 0) {
            console.log(uiWarning('No running containers found'))
            return
          }

          const selected = await promptContainerSelect(
            running,
            'Select container to stop:',
          )
          if (!selected) return
          containerName = selected
        }

        const config = await containerManager.getConfig(containerName)
        if (!config) {
          if (options.json) {
            console.log(
              JSON.stringify({
                error: `Container "${containerName}" not found`,
              }),
            )
          } else {
            console.error(uiError(`Container "${containerName}" not found`))
          }
          process.exit(1)
        }

        // Remote containers are managed externally
        if (isRemoteContainer(config)) {
          if (options.json) {
            console.log(
              JSON.stringify({
                success: false,
                name: containerName,
                status: 'linked',
                error: `"${containerName}" is a linked remote database — managed externally.`,
              }),
            )
          } else {
            console.error(
              uiError(
                `"${containerName}" is a linked remote database — managed externally.`,
              ),
            )
          }
          process.exit(1)
        }

        const running = await processManager.isRunning(containerName, {
          engine: config.engine,
        })
        if (!running && config.engine !== Engine.MariaDB) {
          if (options.json) {
            console.log(
              JSON.stringify({
                error: `Container "${containerName}" is not running`,
              }),
            )
            process.exit(1)
          }
          console.log(uiWarning(`Container "${containerName}" is not running`))
          return
        }

        const engine = getEngine(config.engine)

        const spinner = options.json
          ? null
          : createSpinner(`Stopping ${containerName}...`)
        spinner?.start()

        // For PostgreSQL, check if engine binary is installed
        // If not, use fallback process kill
        let usedFallback = false
        if (config.engine === Engine.PostgreSQL) {
          const isInstalled = await engine.isBinaryInstalled(config.version)
          if (!isInstalled) {
            if (spinner) {
              spinner.text = `Stopping ${containerName} (engine missing, using fallback)...`
            }
            const killed = await processManager.killProcess(containerName, {
              engine: config.engine,
            })
            if (!killed) {
              spinner?.fail(`Failed to stop "${containerName}"`)
              console.log(
                chalk.gray(
                  `  The PostgreSQL ${config.version} engine is not installed.`,
                ),
              )
              console.log(
                chalk.gray(
                  `  Run "spindb engines download postgresql ${config.version.split('.')[0]}" to reinstall.`,
                ),
              )
              process.exit(1)
            }
            usedFallback = true
          }
        }

        if (!usedFallback) {
          await engine.stop(config)
        }

        await containerManager.updateConfig(containerName, {
          status: 'stopped',
        })

        spinner?.succeed(`Container "${containerName}" stopped`)

        if (options.json) {
          console.log(
            JSON.stringify({
              success: true,
              stopped: [containerName],
              count: 1,
            }),
          )
        }
      } catch (error) {
        const e = error as Error
        if (options.json) {
          console.log(JSON.stringify({ error: e.message }))
        } else {
          console.error(uiError(e.message))
        }
        process.exit(1)
      }
    },
  )
