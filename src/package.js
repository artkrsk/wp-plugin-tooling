import { execSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'
import { zipSync } from 'fflate'
import { deriveAutoloaderSuffix } from './config.js'
import { buildJs, bundleOverrides } from './js.js'
import { log } from './log.js'
import { buildCss } from './sass.js'

const COMPOSER_AUTOLOAD_FILES = [
  'ClassLoader.php',
  'InstalledVersions.php',
  'LICENSE',
  'autoload_classmap.php',
  'autoload_files.php',
  'autoload_namespaces.php',
  'autoload_psr4.php',
  'autoload_real.php',
  'autoload_static.php',
  'installed.php',
  'platform_check.php'
]

const notHidden = (src) => !path.basename(src).startsWith('.')

function emptyDir(dir) {
  mkdirSync(dir, { recursive: true })
  for (const entry of readdirSync(dir)) {
    rmSync(path.join(dir, entry), { recursive: true, force: true })
  }
}

export async function buildRelease(ctx) {
  const { staging, zip } = ctx.paths
  const slug = ctx.config.slug

  // Empty staging IN PLACE — never delete the dir itself: wp-env harnesses
  // bind-mount it into test containers, and removing the mounted inode severs
  // the mount (on Linux and macOS Docker Desktop alike) until the environment
  // restarts.
  emptyDir(staging)
  rmSync(zip, { force: true })

  cpSync(ctx.paths.plugin, staging, { recursive: true, filter: notHidden })
  cpSync(ctx.paths.php, path.join(staging, 'src/php'), {
    recursive: true,
    filter: (src) =>
      notHidden(src) &&
      src !== ctx.paths.libraryDir &&
      !src.startsWith(ctx.paths.libraryDir + path.sep)
  })
  cpSync(ctx.paths.vendorPrefixed, path.join(staging, 'vendor-prefixed'), {
    recursive: true,
    filter: notHidden
  })
  copyFileSync(ctx.paths.composerJson, path.join(staging, 'composer.json'))
  // composer.lock deliberately not shipped (dev-dependency metadata, no runtime role)

  // Pin the autoloader class suffix: dump-autoload reuses the suffix found in the
  // copied autoload_real.php (the repo vendor's), and identically-named
  // ComposerAutoloaderInit* classes fatal when the repo and the shipped plugin load
  // in one PHP process — which a PHPUnit harness does per run. Derived from the
  // slug so sibling plugins never collide; the config override exists for
  // byte-parity testing against legacy hardcoded suffixes.
  const autoloaderSuffix = ctx.config.vendor.autoloaderSuffix ?? deriveAutoloaderSuffix(slug)
  const stagedComposerJson = path.join(staging, 'composer.json')
  const stagedComposer = JSON.parse(readFileSync(stagedComposerJson, 'utf8'))
  stagedComposer.config = {
    ...stagedComposer.config,
    'autoloader-suffix': autoloaderSuffix
  }
  writeFileSync(stagedComposerJson, `${JSON.stringify(stagedComposer, null, 2)}\n`)

  if (ctx.config.vendor.autoloaderOnly) {
    // Packages live prefixed in vendor-prefixed/ — vendor/ ships the autoloader only
    mkdirSync(path.join(staging, 'vendor/composer'), { recursive: true })
    copyFileSync(
      path.join(ctx.paths.vendor, 'autoload.php'),
      path.join(staging, 'vendor/autoload.php')
    )
    for (const file of COMPOSER_AUTOLOAD_FILES) {
      const src = path.join(ctx.paths.vendor, 'composer', file)
      if (existsSync(src)) copyFileSync(src, path.join(staging, 'vendor/composer', file))
    }
    dropDevPackages(path.join(staging, 'vendor/composer/installed.php'))
  } else {
    cpSync(ctx.paths.vendor, path.join(staging, 'vendor'), { recursive: true, filter: notHidden })
  }

  const libraryOut = path.join(staging, 'src/php/libraries', slug)
  await buildJs(ctx, { dev: false, outfile: path.join(libraryOut, `${slug}.js`) })
  for (const bundle of ctx.bundles) {
    await buildJs(ctx, {
      dev: false,
      outfile: path.join(libraryOut, bundle.outFile),
      ...bundleOverrides(bundle)
    })
  }
  buildCss(ctx, { dev: false, outfile: path.join(libraryOut, `${slug}.css`) })

  log.info('Generating optimized autoloader in staging…')
  execSync('composer dump-autoload --optimize --no-dev', { cwd: staging, stdio: 'inherit' })

  zipDirectory(staging, zip, slug)
  assertRelease(ctx)
  const size = (statSync(zip).size / 1024).toFixed(0)
  log.success(`Release ready: ${zip} (${size} KB)`)

  if (ctx.paths.devTarget) {
    mirrorToDevTarget(ctx)
  }
}

// Composer's InstalledVersions requires this file and reads it for every autoloader in the
// process, so it has to ship, and what it lists counts as installed for the whole site.
// dump-autoload never rewrites it. Edited as text: evaluating it would resolve its __DIR__ paths.
function dropDevPackages(file) {
  const trimmed = readFileSync(file, 'utf8')
    .replace(/^ {8}'[^']+' => array\(\n(?: {12}.*\n)*? {8}\),\n/gm, (entry) =>
      entry.includes("'dev_requirement' => true") ? '' : entry
    )
    .replace("'dev' => true", "'dev' => false")
  if (trimmed.includes("'dev_requirement' => true")) {
    throw new Error(`Development packages left in ${file} — did Composer change its format?`)
  }
  writeFileSync(file, trimmed)
}

// Same in-place emptying as staging (the consumer may be watching or bind-mounting the dir).
// The slug guard keeps a mistyped DEV_TARGET (e.g. the plugins/ dir itself) from wiping siblings.
function mirrorToDevTarget(ctx) {
  const { staging, devTarget } = ctx.paths
  if (path.basename(devTarget) !== ctx.config.slug) {
    throw new Error(`DEV_TARGET must end in "${ctx.config.slug}" — refusing to empty ${devTarget}`)
  }
  emptyDir(devTarget)
  cpSync(staging, devTarget, { recursive: true, filter: notHidden })
  log.success(`Release mirrored → ${devTarget}`)
}

// Staging lives across builds (emptied in place, see buildRelease), so macOS can
// drop .DS_Store into it at any moment — filter hidden entries at the zip boundary
function zipDirectory(dir, zipPath, rootName) {
  const entries = {}
  for (const entry of readdirSync(dir, { recursive: true }).map(String)) {
    if (path.basename(entry).startsWith('.')) continue
    const file = path.join(dir, entry)
    const stat = statSync(file)
    const isDir = stat.isDirectory()
    // os 3 = Unix: the upper 16 bits of attrs are the file mode, the lower the DOS
    // directory/archive flag
    const attrs = (stat.mode << 16) | (isDir ? 0x10 : 0x20)
    entries[`${rootName}/${entry}${isDir ? '/' : ''}`] = [
      isDir ? new Uint8Array() : readFileSync(file),
      { os: 3, attrs, mtime: stat.mtime, level: isDir ? 0 : 6 }
    ]
  }
  writeFileSync(zipPath, zipSync(entries))
}

function assertRelease(ctx) {
  const slug = ctx.config.slug
  // .DS_Store is not scanned here: staging persists across builds and macOS may
  // recreate it at any time — the zip-entry filter keeps it out of the release.
  const entries = readdirSync(ctx.paths.staging, { recursive: true }).map(String)
  const offenders = entries.filter(
    (e) => e.endsWith('.map') || path.basename(e) === 'composer.lock'
  )
  if (offenders.length > 0) {
    throw new Error(`Dev artifacts leaked into release: ${offenders.join(', ')}`)
  }
  const required = [
    `${slug}.php`,
    'readme.txt',
    'composer.json',
    'vendor/autoload.php',
    `src/php/libraries/${slug}/${slug}.js`,
    ...ctx.bundles.map((b) => `src/php/libraries/${slug}/${b.outFile}`),
    ...(ctx.paths.sassEntry ? [`src/php/libraries/${slug}/${slug}.css`] : [])
  ]
  for (const rel of required) {
    if (!existsSync(path.join(ctx.paths.staging, rel))) {
      throw new Error(`Missing from release: ${rel}`)
    }
  }
  // A U+FEFF anywhere but byte 0 is invisible in review and silently kills the statement after it.
  const libDir = `src/php/libraries/${slug}/`
  for (const rel of entries) {
    if (!rel.startsWith(libDir) || !/\.(css|js)$/.test(rel)) continue
    if (readFileSync(path.join(ctx.paths.staging, rel), 'utf8').indexOf('﻿') > 0) {
      throw new Error(`Stray U+FEFF inside ${rel} — it silently kills the statement that follows`)
    }
  }
  const bundleHead = readFileSync(
    path.join(ctx.paths.staging, `src/php/libraries/${slug}/${slug}.js`),
    'utf8'
  ).slice(0, 200)
  if (!bundleHead.includes(`v${ctx.version}`)) {
    throw new Error(`Bundle banner does not carry v${ctx.version}`)
  }
  const mainFile = readFileSync(path.join(ctx.paths.staging, `${slug}.php`), 'utf8')
  if (!mainFile.includes(`Version: ${ctx.version}`)) {
    throw new Error('Staged main file header Version mismatch')
  }
  const zipBytes = statSync(ctx.paths.zip).size
  if (zipBytes === 0) throw new Error('Empty zip')
  const budget = ctx.config.zip.budgetMb * 1024 * 1024
  if (zipBytes > budget) {
    throw new Error(
      `Zip is ${(zipBytes / 1024 / 1024).toFixed(2)} MB — over the ${ctx.config.zip.budgetMb} MB budget`
    )
  }
}
