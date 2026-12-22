import { LOCAL_FILES } from 'playwriter/src/site-approval'

const id = location.hash.slice(1)
const byId = (name: string) => document.getElementById(name)!

chrome.runtime.sendMessage({ action: 'approvalQuestion', id }).then((question?: { site?: string }) => {
  if (!question) {
    window.close()
    return
  }
  const { site } = question
  byId('title').textContent = site ? `Allow agents to use ${site === LOCAL_FILES ? 'your local files' : site}?` : 'Allow agents to see all open tabs?'
  byId('description').textContent = site
    ? 'Agents can read and change this site with your account.'
    : 'Agents can see the title and address of every tab.'
  byId('tab').textContent = site ? 'Allow in this tab' : 'Allow once'
  // The user can be typing or clicking when the window opens
  setTimeout(() => {
    for (const button of document.querySelectorAll('button')) {
      button.disabled = false
      button.addEventListener('click', async () => {
        await chrome.runtime.sendMessage({ action: 'approvalAnswer', id, answer: button.id })
        window.close()
      })
    }
  }, 500)
})
