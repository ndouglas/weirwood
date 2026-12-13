// weirwood [serve | analyze | approve-round | export <path> | purge --yes-delete-everything]
//
//   serve            the default: DM loop, web, metrics listener and hourly lifecycle, until SIGTERM
//   analyze          sealed analysis of finished participants (only after GRACE_ENDS)
//   approve-round    queue quote/transcript approval requests; the running `serve` sends them
//   export <path>    write the consent-filtered bundle
//   purge --yes-delete-everything
//                    leave every DM, delete every row and the database files. Stop serve first.
//
// Output is the JSON event log on stdout. Errors are reported by class and code only; the one
// human-readable line is a bad-configuration message, which names the variable but never its value.

import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ConfigError, loadConfig, type Config } from './config.js'
import { log } from './log.js'
import { analyze, approveRound, exportTo, installCrashHandlers, serve, wire, type Overrides } from './main.js'
import { purge, ServeRunning } from './purge.js'

export const USAGE = 'usage: weirwood [serve | analyze | approve-round | export <path> | purge --yes-delete-everything]'
export const PURGE_FLAG = '--yes-delete-everything'

type Command = { name: 'serve' | 'analyze' | 'approve-round' | 'purge' } | { name: 'export'; path: string }

export function parseArgs(argv: string[]): Command | null {
  const [cmd = 'serve', ...rest] = argv
  switch (cmd) {
    case 'serve':
    case 'analyze':
    case 'approve-round':
      return rest.length === 0 ? { name: cmd } : null
    case 'export':
      return rest.length === 1 && rest[0] !== '' ? { name: 'export', path: rest[0]! } : null
    case 'purge':
      return rest.length === 1 && rest[0] === PURGE_FLAG ? { name: 'purge' } : null
    default:
      return null
  }
}

/**
 * Runs one command and resolves to the exit code. `serve` resolves only after a graceful stop
 * (SIGTERM or SIGINT). `overrides` is the test seam (see main.ts).
 */
export async function run(argv: string[], env: NodeJS.ProcessEnv = process.env, overrides: Overrides = {}): Promise<number> {
  const cmd = parseArgs(argv)
  if (!cmd) {
    process.stderr.write(USAGE + '\n')
    return 2
  }
  let config: Config
  try {
    config = loadConfig(env)
  } catch (e) {
    // ConfigError messages name the variable and the rule, never the value.
    process.stderr.write(`weirwood: invalid configuration: ${e instanceof ConfigError ? e.message : 'unreadable'}\n`)
    log.error('config_invalid', e)
    return 78 // EX_CONFIG
  }
  log.event('config_loaded')
  const svc = wire(config, overrides)
  try {
    switch (cmd.name) {
      case 'serve': {
        const running = await serve(svc)
        await new Promise<void>((resolve) => {
          const onSignal = () => {
            process.off('SIGTERM', onSignal)
            process.off('SIGINT', onSignal)
            void running.stop().then(resolve, (e: unknown) => {
              log.error('command_failed', e)
              resolve()
            })
          }
          process.on('SIGTERM', onSignal)
          process.on('SIGINT', onSignal)
        })
        return 0
      }
      case 'analyze':
        await analyze(svc)
        break
      case 'approve-round':
        approveRound(svc)
        break
      case 'export':
        await exportTo(svc, cmd.path)
        break
      case 'purge': {
        try {
          await svc.chat.login()
        } catch (e) {
          // Deleting the data matters more than leaving the DMs: go on, and the count says how many weren't left.
          log.error('chat_error', e)
        }
        try {
          await purge({ db: svc.db, dbPath: config.dbPath, participants: svc.participants, chat: svc.chat, now: svc.clock })
        } catch (e) {
          if (!(e instanceof ServeRunning)) throw e
          log.event('purge_refused')
          process.stderr.write('weirwood: serve is running against this database (fresh heartbeat). Stop it first; nothing was changed.\n')
          return 1
        }
        return 0 // purge closed the database
      }
    }
    return 0
  } catch (e) {
    log.error('command_failed', e)
    return 1
  } finally {
    if (svc.db.open) svc.db.close() // serve and purge close it themselves
  }
}

function isEntry(): boolean {
  const argv1 = process.argv[1]
  if (!argv1) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(argv1)).href
  } catch {
    return false
  }
}

if (isEntry()) {
  installCrashHandlers()
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      log.error('command_failed', e)
      process.exit(1)
    },
  )
}
