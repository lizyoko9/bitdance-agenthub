import fs from 'node:fs'
import path from 'node:path'
const root = JSON.stringify(process.cwd())
for (const [name, expected, replacement] of [
  ['.next/standalone/server.js', 2, '__dirname'],
  ['.next/standalone/.next/required-server-files.json', 3, '"."'],
]) {
  const src = fs.readFileSync(name, 'utf8')
  if (src.split(root).length - 1 !== expected) throw new Error('Unexpected generated layout in ' + name)
  const content = src.replaceAll(root, replacement)
  if (name.endsWith('.json')) JSON.parse(content)
  fs.writeFileSync(name, content)
}
fs.mkdirSync('desktop-notices', { recursive: true })
for (const [source, name] of [
  ['node_modules/electron/dist/LICENSE', 'LICENSE.electron.txt'],
  ['node_modules/electron/dist/LICENSES.chromium.html', 'LICENSES.chromium.html'],
  ['node_modules/@anthropic-ai/claude-agent-sdk/LICENSE.md', 'LICENSE.claude.md'],
  ['node_modules/@openai/codex-sdk/LICENSE', 'LICENSE.codex.txt'],
  ['LICENSE', 'LICENSE.AgentHub.txt'],
]) fs.copyFileSync(source, path.join('desktop-notices', name))
