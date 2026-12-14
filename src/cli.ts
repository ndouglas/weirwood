// weirwood [serve | analyze | approve-round | export <path> | purge --yes-delete-everything | leave-all --yes-leave-every-dm]
//
//   serve            the default: DM loop, web, metrics listener and hourly lifecycle, until SIGTERM.
//                    Refuses to start while another instance's heartbeat is fresh.
//   analyze          sealed analysis of finished participants (only after GRACE_ENDS)
//   approve-round    queue quote/transcript approval requests; the running `serve` sends them
//   export <path>    write the consent-filtered bundle
//   purge --yes-delete-everything
//                    leave every DM, delete every row and the database files. Stop serve first.
//   leave-all --yes-leave-every-dm
//                    recovery: leave every DM Bluesky lists for the bot (no database needed)
//
// Every command but serve and leave-all needs an existing database: a wrong DB_PATH is refused,
// never silently created. Output is the JSON event log on stdout; errors are reported by class and
// code only. The human-readable lines on stderr are fixed text, or a configuration message that
// names the variable but never its value.

import { existsSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ConfigError, loadConfig, type Config } from './config.js'
import { log } from './log.js'
import { analyze, approveRound, exportTo, installCrashHandlers, makeChat, serve, wire, type Overrides } from './main.js'
import { leaveAll, purge, PurgeAborted, ServeRunning } from './purge.js'

export const USAGE = 'usage: weirwood [serve | analyze | approve-round | export <path> | purge --yes-delete-everything | leave-all --yes-leave-every-dm]'
export const PURGE_FLAG = '--yes-delete-everything'
export const LEAVE_ALL_FLAG = '--yes-leave-every-dm'

const MSG = {
  noDb: 'weirwood: no database at DB_PATH; nothing was done.\n',
  serveRunning: 'weirwood: serve is running against this database (fresh heartbeat). Stop it first; nothing was changed.\n',
  purgeAborted: 'weirwood: could not log in to Bluesky or list the DMs, so none could be left; nothing was changed.\n',
  leaveFailed: 'weirwood: some DMs could not be left (see leaveFailed in the log). Run leave-all --yes-leave-every-dm to retry.\n',
  leaveAllAborted: 'weirwood: could not log in to Bluesky or list the DMs; nothing was left.\n',
  analysisCapped: 'weirwood: analysis stopped at the spend cap ($300 total less the $2 reserve, or the daily cap); some participants are not coded.\n',
}

type Command = { name: 'serve' | 'analyze' | 'approve-round' | 'purge' | 'leave-all' } | { name: 'export'; path: string }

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
    case 'leave-all':
      return rest.length === 1 && rest[0] === LEAVE_ALL_FLAG ? { name: 'leave-all' } : null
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

  if (cmd.name === 'leave-all') {
    try {
      const r = await leaveAll(makeChat(config, overrides))
      if (r.leaveFailed === 0) return 0
      process.stderr.write(MSG.leaveFailed)
      return 1
    } catch (e) {
      if (!(e instanceof PurgeAborted)) log.error('command_failed', e)
      process.stderr.write(MSG.leaveAllAborted)
      return 1
    }
  }

  const mustExist = cmd.name !== 'serve'
  if (mustExist && !existsSync(config.dbPath)) {
    log.event('db_missing')
    process.stderr.write(MSG.noDb)
    return 1
  }
  let svc
  try {
    svc = wire(config, overrides, { mustExist })
  } catch (e) {
    log.error('command_failed', e)
    return 1
  }
  try {
    switch (cmd.name) {
      case 'serve': {
        let running
        try {
          running = await serve(svc)
        } catch (e) {
          if (!(e instanceof ServeRunning)) throw e
          log.event('serve_refused')
          process.stderr.write(MSG.serveRunning)
          return 1
        }
        const r = running
        await new Promise<void>((resolve) => {
          const onSignal = () => {
            process.off('SIGTERM', onSignal)
            process.off('SIGINT', onSignal)
            void r.stop().then(resolve, (e: unknown) => {
              log.error('command_failed', e)
              resolve()
            })
          }
          process.on('SIGTERM', onSignal)
          process.on('SIGINT', onSignal)
        })
        return 0
      }
      case 'analyze': {
        const r = await analyze(svc)
        if (!r.capped) return 0
        process.stderr.write(MSG.analysisCapped)
        return 1
      }
      case 'approve-round':
        approveRound(svc)
        return 0
      case 'export':
        await exportTo(svc, cmd.path)
        return 0
      case 'purge': {
        let stats
        try {
          stats = await purge({ db: svc.db, dbPath: config.dbPath, participants: svc.participants, chat: svc.chat, now: svc.clock })
        } catch (e) {
          if (e instanceof ServeRunning) {
            log.event('purge_refused')
            process.stderr.write(MSG.serveRunning)
            return 1
          }
          if (e instanceof PurgeAborted) {
            log.event('purge_aborted')
            process.stderr.write(MSG.purgeAborted)
            return 1
          }
          throw e
        }
        if (stats.leaveFailed === 0) return 0
        process.stderr.write(MSG.leaveFailed)
        return 1
      }
      default:
        return 2 // leave-all is handled above
    }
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
