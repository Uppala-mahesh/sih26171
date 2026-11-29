import { copyFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const runtimeDir = join(root, 'public', 'transformers')
const wasmSource = join(
  root,
  'node_modules',
  '@huggingface',
  'transformers',
  'node_modules',
  'onnxruntime-web',
  'dist',
)
const wasmTarget = join(runtimeDir, 'ort')

await mkdir(wasmTarget, { recursive: true })
await build({
  entryPoints: [join(root, 'src', 'offscreen-transformers.ts')],
  outfile: join(runtimeDir, 'transformers.web.min.js'),
  bundle: true,
  minify: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome116',
  conditions: ['browser', 'onnxruntime-web-use-extern-wasm'],
  legalComments: 'none',
})

for (const file of ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
  await copyFile(join(wasmSource, file), join(wasmTarget, file))
}
