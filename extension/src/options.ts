import {
  REMOTE_TUNNEL_BASE_DOMAIN,
  REMOTE_TUNNEL_BASE_DOMAIN_STORAGE_KEY,
  isDefaultRemoteTunnelBaseDomain,
  parseRemoteTunnelBaseDomain,
} from 'playwriter/src/remote-control'

const form = document.getElementById('options-form') as HTMLFormElement | null
const domainInput = document.getElementById('tunnel-base-domain') as HTMLInputElement | null
const resetButton = document.getElementById('reset-button') as HTMLButtonElement | null
const statusEl = document.getElementById('status') as HTMLElement | null

function setStatus(message: string, kind: 'success' | 'error' | ''): void {
  if (!statusEl) {
    return
  }
  statusEl.textContent = message
  statusEl.className = kind
}

async function loadOptions(): Promise<void> {
  if (!domainInput) {
    return
  }
  const stored = await chrome.storage.local.get(REMOTE_TUNNEL_BASE_DOMAIN_STORAGE_KEY)
  const raw = stored[REMOTE_TUNNEL_BASE_DOMAIN_STORAGE_KEY]
  domainInput.value = typeof raw === 'string' && !isDefaultRemoteTunnelBaseDomain(raw) ? raw : ''
}

form?.addEventListener('submit', (event) => {
  event.preventDefault()
  if (!domainInput) {
    return
  }
  let normalized: string
  try {
    normalized = parseRemoteTunnelBaseDomain(domainInput.value)
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), 'error')
    return
  }

  if (isDefaultRemoteTunnelBaseDomain(normalized)) {
    void chrome.storage.local
      .remove(REMOTE_TUNNEL_BASE_DOMAIN_STORAGE_KEY)
      .then(() => {
        domainInput.value = ''
        setStatus(`Using default (${REMOTE_TUNNEL_BASE_DOMAIN})`, 'success')
      })
      .catch((error: Error) => {
        setStatus(`Could not save: ${error.message}`, 'error')
      })
    return
  }

  void chrome.storage.local
    .set({ [REMOTE_TUNNEL_BASE_DOMAIN_STORAGE_KEY]: normalized })
    .then(() => {
      domainInput.value = normalized
      setStatus(`Saved: ${normalized}`, 'success')
    })
    .catch((error: Error) => {
      setStatus(`Could not save: ${error.message}`, 'error')
    })
})

resetButton?.addEventListener('click', () => {
  if (!domainInput) {
    return
  }
  void chrome.storage.local
    .remove(REMOTE_TUNNEL_BASE_DOMAIN_STORAGE_KEY)
    .then(() => {
      domainInput.value = ''
      setStatus(`Reset to ${REMOTE_TUNNEL_BASE_DOMAIN}`, 'success')
    })
    .catch((error: Error) => {
      setStatus(`Could not reset: ${error.message}`, 'error')
    })
})

void loadOptions()
