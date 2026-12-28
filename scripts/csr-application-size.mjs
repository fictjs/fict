#!/usr/bin/env node

import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { chromium } from '@playwright/test'

import fict from '../packages/vite-plugin/dist/index.js'

import {
  verifyCsrTable,
  verifyLocalCounters,
  verifySharedCounters,
} from './lib/csr-application.mjs'
import { verifyTemplateLinks } from './lib/csr-template-links.mjs'

const repo = path.resolve(import.meta.dirname, '..')
const requireVite = createRequire(path.join(repo, 'packages/vite-plugin/package.json'))
const vite = await import(pathToFileURL(requireVite.resolve('vite')).href)
const nativeCompilerPath = path.resolve(
  process.env.FICT_COMPILER_NATIVE_PATH ??
    path.join(repo, 'target/release/fict_compiler_napi.node'),
)

const root = await mkdtemp(path.join(tmpdir(), 'fict-csr-'))
let browser
try {
  await mkdir(path.join(root, 'node_modules'))
  await symlink(path.join(repo, 'packages/fict'), path.join(root, 'node_modules/fict'), 'junction')
  const table = await readFile(
    new URL('./fixtures/runtime-benchmark/main.tsx', import.meta.url),
    'utf8',
  )
  browser = await chromium.launch()
  const setup = {
    vite,
    fict,
    root,
    nativeCompilerPath,
    browser,
    runtimeDir: path.join(repo, 'packages/runtime/dist'),
  }
  await verifyLocalCounters(setup, 10_000)
  await verifySharedCounters(
    setup,
    await readFile(path.join(repo, 'examples/counter-basic/src/main.tsx'), 'utf8'),
  )
  await verifyCsrTable(setup, table)
  await verifyTemplateLinks(setup)
} finally {
  await browser?.close()
  await rm(root, { recursive: true, force: true })
}
