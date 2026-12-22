import { LOCAL_FILES, type SiteQuestion } from 'playwriter/src/site-approval'

const id = location.hash.slice(1)
const byId = (name: string) => document.getElementById(name)!
const buttons = [...document.querySelectorAll('button')]

// Only the hostname comes from the web. Page titles can contain any text, so the window never shows them.
const DESCRIPTIONS = {
  open: 'An agent wants to open this site. Agents can then read and change it with your account.',
  use: 'An agent wants to use a tab that shows this site. Agents can then read and change it with your account.',
  listTabs: 'An agent wants the title and address of every open tab.',
}

function showQuestion(question: SiteQuestion): void {
  const title = byId('title')
  if (question.action === 'listTabs') {
    title.textContent = 'Allow agents to see all open tabs?'
    byId('tab').textContent = 'Allow once'
    document.title = title.textContent
  } else {
    const site = question.site === LOCAL_FILES ? 'your local files' : question.site
    const name = document.createElement('strong')
    name.id = 'site'
    // Break long names after a dot, not inside a label
    name.append(...site.split('.').flatMap((label, index) => (index === 0 ? [label] : [document.createElement('wbr'), `.${label}`])))
    title.append('Allow agents to use ', name)
    byId('tab').textContent = 'Allow until this tab closes'
    document.title = `Allow agents to use ${site}?`
  }
  byId('description').textContent = DESCRIPTIONS[question.action]
}

// The user can be typing or clicking in another window when this one opens. The buttons work only
// after this window has had the focus for a moment, and no button has the focus by default.
let armTimer: ReturnType<typeof setTimeout> | undefined
function arm(): void {
  clearTimeout(armTimer)
  for (const button of buttons) button.disabled = true
  if (!document.hasFocus()) return
  armTimer = setTimeout(() => {
    for (const button of buttons) button.disabled = false
  }, 500)
}

const question: SiteQuestion | undefined = await chrome.runtime.sendMessage({ action: 'approvalQuestion', id })
if (!question) window.close()
else {
  showQuestion(question)
  // Fit the window to the text, so it never scrolls
  const extra = Math.ceil(document.body.getBoundingClientRect().height) - innerHeight
  void chrome.windows.getCurrent().then(({ id, height }) => {
    if (extra !== 0 && id !== undefined && height) return chrome.windows.update(id, { height: height + extra })
  })
  addEventListener('focus', arm)
  addEventListener('blur', arm)
  arm()
  for (const button of buttons) {
    button.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ action: 'approvalAnswer', id, answer: button.id })
      window.close()
    })
  }
  // Escape closes the window. That blocks this action and saves no answer.
  addEventListener('keydown', (event) => {
    if (event.key === 'Escape') window.close()
  })
}
