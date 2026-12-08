import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const bundles = new Map()

export function afterPack({ appOutDir, arch, packager, targets }) {
  const dmg = targets.find(target => target.name === 'dmg')
  if (!dmg) return
  const bundle = path.join(appOutDir, packager.appInfo.productFilename + '.app')
  const aliases = '.next/standalone/.next/node_modules'
  const generated = path.join(packager.projectDir, aliases)
  const installed = path.join(bundle, 'Contents/Resources/app.asar.unpacked', aliases)
  // The builder inserts a node_modules exclusion before the first explicit dependency glob.
  // Check the actual bundle, including scoped aliases and their symlink targets.
  for (const entry of readdirSync(generated)) {
    const names = entry.startsWith('@')
      ? readdirSync(path.join(generated, entry)).map(name => path.join(entry, name))
      : [entry]
    for (const name of names) {
      if (!existsSync(path.join(installed, name, 'package.json'))) {
        throw new Error(`Missing packaged Next.js dependency alias: ${name}`)
      }
    }
  }
  bundles.set(arch, bundle)
  if (dmg.options.size != null) return

  // Reserve space for HFS+ allocation, metadata and signing before dmgbuild shrinks the volume.
  const kib = parseInt(execFileSync('/usr/bin/du', ['-A', '-l', '-s', '-k', bundle], { encoding: 'utf8' }), 10)
  dmg.options.size = Math.ceil(kib / 1024 * 1.25 + 128) + 'm'
}

export function artifactBuildCompleted({ file, target, arch, packager }) {
  if (target?.name !== 'dmg' || !file?.endsWith('.dmg')) return
  const source = packager.info.options.prepackaged ?? bundles.get(arch)
  if (!source) throw new Error(`Cannot locate the source application for ${file}`)
  const mount = mkdtempSync(path.join(tmpdir(), 'agenthub-dmg-'))
  let attached = false
  try {
    execFileSync('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, file])
    attached = true
    const installed = path.join(mount, path.basename(source))
    // dmgbuild can return success when ditto has copied only part of the application.
    const differences = execFileSync('/usr/bin/rsync', [
      '--dry-run', '--recursive', '--links', '--perms', '--checksum', '--itemize-changes', '--delete',
      source + '/', installed + '/',
    ], { encoding: 'utf8' }).trim()
    if (differences) throw new Error(`Incomplete or changed application in ${file}:\n${differences}`)
  } finally {
    if (attached) execFileSync('/usr/bin/hdiutil', ['detach', mount])
    rmdirSync(mount)
  }
}
