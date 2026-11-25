import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('../', import.meta.url)
const read = path => readFileSync(new URL(path, root), 'utf8')
const files = []
function walk(directory) {
  for (const entry of readdirSync(new URL(directory, root), { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (/\.(?:ts|yml|json)$/.test(entry.name)) files.push(path)
  }
}
walk('src')
walk('config')

const forbidden = /CurrentEngine|anu-ai|apps\/web|whatsapp|iMessage|freeHours|hourlyQuota|hourly_quota/i
for (const file of files) {
  const source = read(file)
  if (forbidden.test(source)) throw new Error(`out-of-scope legacy reference in ${file}`)
}
const contracts = read('src/contracts.ts')
if (!/readonly name: 'hermes'/.test(contracts)) throw new Error('Hermes is not the sole AgentRuntime name')
if (!/registerTelegramWebhook/.test(read('src/app.ts'))) throw new Error('Telegram webhook is not composed')
if (/registerTelegramWebhook[\s\S]*registerTelegramWebhook/.test(read('src/app.ts').replace('registerTelegramWebhook', ''))) {
  throw new Error('unexpected duplicate webhook registration')
}
const pkg = JSON.parse(read('package.json'))
for (const name of ['express', 'socket.io', 'whatsapp-web.js']) {
  if (pkg.dependencies?.[name] || pkg.devDependencies?.[name]) throw new Error(`out-of-scope dependency: ${name}`)
}
console.log('ANU_SCOPE_OK')
