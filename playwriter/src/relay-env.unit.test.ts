import { expect, test } from 'vitest'
import { getRelayEnv } from './relay-env.js'

test('the relay does not get private variables of the process that starts it', () => {
  const env = getRelayEnv({
    PATH: '/usr/bin',
    HOME: '/home/user',
    OPENAI_API_KEY: 'secret',
    GITHUB_TOKEN: 'secret',
    NODE_AUTH_TOKEN: 'secret',
    DATABASE_URL: 'secret',
    PLAYWRITER_API_KEY: 'secret',
    PLAYWRITER_CLOUD_TOKEN: 'secret',
  })
  expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/user' })
})

test('the relay keeps its own settings, proxies, locale and Windows names', () => {
  const env = {
    PLAYWRITER_PORT: '19999',
    PLAYWRITER_TOKEN: 'relay-token',
    PLAYWRITER_LOG: 'off',
    DO_NOT_TRACK: '1',
    https_proxy: 'http://proxy.example:8080',
    NO_PROXY: 'localhost',
    LC_ALL: 'en_US.UTF-8',
    Path: 'C:\\Windows\\system32',
    SystemRoot: 'C:\\Windows',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    ELECTRON_RUN_AS_NODE: '1',
  }
  expect(getRelayEnv(env)).toEqual(env)
})
