// Regression test: an MCP pointed at a remote relay (PLAYWRITER_HOST) must start even when that
// relay is down, and its tools must work once the relay is reachable. MCP clients do not restart
// a server that exits at startup, so exiting there left the session without Playwriter.
import { afterAll, describe, expect, it } from 'vitest'
import { startPlayWriterCDPRelayServer, type RelayServer } from './cdp-relay.js'
import { createMCPClient } from './mcp-client.js'

const TEST_PORT = 19983

type ToolResult = { isError?: boolean; content?: Array<{ type: string; text?: string }> }

function readToolResult(result: unknown): { isError: boolean; text: string } {
  const { isError, content = [] } = result as ToolResult
  return { isError: isError === true, text: content.map((part) => part.text ?? '').join('\n') }
}

describe('MCP with a remote relay that is down at startup', () => {
  let relayServer: RelayServer | null = null
  let cleanup: (() => Promise<void>) | null = null

  afterAll(async () => {
    await cleanup?.()
    relayServer?.close()
  })

  it('should start, report the unreachable relay from tools, and work once the relay is up', async () => {
    const mcp = await createMCPClient({ args: ['--host', '127.0.0.1'], port: TEST_PORT })
    cleanup = mcp.cleanup

    const { tools } = await mcp.client.listTools()
    expect(tools.map((tool) => tool.name)).toContain('session_list')

    const down = readToolResult(await mcp.client.callTool({ name: 'session_list', arguments: {} }))
    expect(down.isError).toBe(true)
    expect(down.text).toContain('Cannot connect to remote relay server at 127.0.0.1')

    relayServer = await startPlayWriterCDPRelayServer({ port: TEST_PORT, host: '127.0.0.1' })

    const up = readToolResult(await mcp.client.callTool({ name: 'session_list', arguments: {} }))
    expect(up.isError).toBe(false)
    expect(up.text).toContain('Sessions:')

    // The relay going away mid-session is reported by the tool, and the MCP keeps running
    relayServer.close()
    relayServer = null
    const downAgain = readToolResult(await mcp.client.callTool({ name: 'session_list', arguments: {} }))
    expect(downAgain.isError).toBe(true)
    await mcp.client.ping()
  })
})
