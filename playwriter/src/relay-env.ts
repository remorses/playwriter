/**
 * Environment of the background relay.
 *
 * The relay outlives the process that starts it and runs code for every client,
 * so it must not keep that process's API keys and other private variables. Only
 * what the relay, headless Chrome and ffmpeg need is passed on.
 */

const ALLOWED_PREFIXES = ['PLAYWRITER_', 'LC_', 'XDG_']

const ALLOWED_NAMES = new Set([
  // User, folders and locale
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LANGUAGE',
  'TZ',
  // Windows
  'USERPROFILE',
  'USERNAME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  // Chrome: display, libraries, fonts, sandbox helper, Playwright's download folder
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS',
  'LD_LIBRARY_PATH',
  'NIX_LD',
  'NIX_LD_LIBRARY_PATH',
  'FONTCONFIG_FILE',
  'FONTCONFIG_PATH',
  'CHROME_DEVEL_SANDBOX',
  'PLAYWRIGHT_BROWSERS_PATH',
  // Proxies and certificates
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'NODE_USE_ENV_PROXY',
  'NODE_USE_SYSTEM_CA',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Runtime. Without the last two, process.execPath can start an Electron or Bun app instead of the relay
  'NODE_OPTIONS',
  'ELECTRON_RUN_AS_NODE',
  'BUN_BE_BUN',
  // Telemetry opt-out
  'DO_NOT_TRACK',
])

/** Clients send their cloud login with each session, so the relay never needs the one of its first caller. */
const CLIENT_ONLY_NAMES = new Set(['PLAYWRITER_API_KEY', 'PLAYWRITER_CLOUD_TOKEN'])

export function getRelayEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => {
      // Windows names ignore case, and proxy variables are often lowercase
      const upperName = name.toUpperCase()
      if (CLIENT_ONLY_NAMES.has(upperName)) {
        return false
      }
      return ALLOWED_NAMES.has(upperName) || ALLOWED_PREFIXES.some((prefix) => upperName.startsWith(prefix))
    }),
  )
}
