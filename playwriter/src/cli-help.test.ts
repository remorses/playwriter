// Verifies CLI subprocess behavior and error output.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { describe, expect, test } from 'vitest'

const execFileAsync = promisify(execFile)
const currentDir = path.dirname(fileURLToPath(import.meta.url))
const playwriterDir = path.resolve(currentDir, '..')
const viteNodeBinary = path.join(
  playwriterDir,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'vite-node.cmd' : 'vite-node',
)

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(viteNodeBinary, ['src/cli.ts', ...args], {
    cwd: playwriterDir,
    env: process.env,
  })
}

describe('playwriter cli help', () => {
  test('renders root help without crashing', async () => {
    const { stdout, stderr } = await runCli(['--help'])

    expect(stdout).toContain('playwriter')
    expect(stdout).toContain('serve')
    expect(stderr).toBe('')
  }, 30000)

  test('renders serve help without crashing', async () => {
    const { stdout, stderr } = await runCli(['serve', '--help'])

    expect(stdout).toContain('Start the relay server on this machine')
    expect(stdout).toContain('--replace')
    expect(stderr).toBe('')
  }, 30000)

  test('unknown command exits with code 1', async () => {
    try {
      await runCli(['run'])
      expect.unreachable('should have thrown')
    } catch (error: any) {
      expect(error.code).toBe(1)
      expect(error.stderr).toContain('Unknown command: run')
      expect(error.stderr).toContain('playwriter --help')
    }
  }, 30000)

  test('unknown subcommand exits with code 1', async () => {
    try {
      await runCli(['session', 'nonexistent'])
      expect.unreachable('should have thrown')
    } catch (error: any) {
      expect(error.code).toBe(1)
      expect(error.stdout).toContain('Unknown command: session nonexistent')
      expect(error.stdout).toContain('session new')
    }
  }, 30000)

  test('reports a structured error when no extension is connected', async () => {
    const port = 19995
    const { startPlayWriterCDPRelayServer } = await import('./cdp-relay.js')
    const server = await startPlayWriterCDPRelayServer({ port })

    try {
      const emptyHome = path.join(playwriterDir, 'tmp', 'missing-home')
      await execFileAsync(
        viteNodeBinary,
        ['src/cli.ts', 'session', 'new', '--host', `http://127.0.0.1:${port}`],
        {
          cwd: playwriterDir,
          env: {
            ...process.env,
            HOME: emptyHome,
            USERPROFILE: emptyHome,
            PLAYWRITER_API_KEY: '',
            PLAYWRITER_CLOUD_TOKEN: '',
          },
        },
      )
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toMatchObject({
        code: 1,
        stderr: expect.stringContaining('ERROR code=extension_not_connected'),
      })
      expect((error as { stderr: string }).stderr).toContain('chromewebstore.google.com/detail/playwriter')
    } finally {
      server.close()
    }
  }, 30000)

  test('renders session delete-all in root help and handles empty relay cleanly', async () => {
    const { stdout: helpOut, stderr: helpErr } = await runCli(['--help'])
    expect(helpOut).toContain('session delete-all')
    expect(helpErr).toBe('')

    const port = 19996
    const { startPlayWriterCDPRelayServer } = await import('./cdp-relay.js')
    const server = await startPlayWriterCDPRelayServer({ port })
    try {
      const { stdout, stderr } = await runCli(['session', 'delete-all', '--host', `http://127.0.0.1:${port}`])
      expect(stdout.trim()).toBe('No active sessions')
      expect(stderr).toBe('')
    } finally {
      server.close()
    }
  }, 30000)

  test('deleteAllSessions deletes every listed session and isolates partial failures', async () => {
    const { deleteAllSessions } = await import('./relay-sessions.js')
    const deleted: string[] = []
    const result = await deleteAllSessions({
      relay: { host: 'http://127.0.0.1:19988' },
      list: async () => [
        { id: '1', stateKeys: [], browser: 'Chrome', profile: null, extensionId: 'ext-1', cwd: null },
        { id: '2', stateKeys: [], browser: 'Chrome', profile: null, extensionId: 'ext-1', cwd: null },
        { id: '3', stateKeys: [], browser: 'Chrome', profile: null, extensionId: 'ext-1', cwd: null },
      ],
      del: async ({ sessionId }) => {
        if (sessionId === '2') {
          throw new Error('session busy')
        }
        deleted.push(sessionId)
        return sessionId === '3' ? { warning: 'kept user tab' } : {}
      },
    })

    expect(deleted).toEqual(['1', '3'])
    expect(result).toEqual({
      deletedIds: ['1', '3'],
      failed: [{ sessionId: '2', error: 'session busy' }],
      warnings: ['kept user tab'],
    })
  })
})
