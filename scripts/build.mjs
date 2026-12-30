import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'

const html = await readFile('src/index.html', 'utf8')
const vendors = [
  'react',
  'react-dom',
  'scheduler',
  'lucide-react',
  '@fontsource-variable/geist',
  '@fontsource-variable/jetbrains-mono',
]
const notices = await Promise.all(
  vendors.map(async (name) => name + '\n' + (await readFile('node_modules/' + name + '/LICENSE', 'utf8'))),
)

async function bundle() {
  const { outputFiles } = await build({
    entryPoints: ['src/ui/main.tsx'],
    bundle: true,
    minify: true,
    write: false,
    outdir: 'dist',
    target: ['es2022'],
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'dataurl' },
    legalComments: 'inline',
  })
  const file = (ext) => outputFiles.find((f) => f.path.endsWith(ext)).text
  const result = html
    .replace('/*STYLE*/', () => file('.css'))
    .replace('/*CODE*/', () => file('.js'))
    .replace('LICENSES', () =>
      notices
        .join('\n')
        .replaceAll('--', '–')
        .replace(/[ \t]+$/gm, ''),
    )
  await mkdir('dist', { recursive: true })
  await writeFile('dist/index.html', result)
  return result
}

const initial = await bundle()
console.log(
  'Wrote dist/index.html (' + Math.round(Buffer.byteLength(initial) / 1024) + ' KiB, all assets embedded)',
)
if (process.argv.includes('--serve')) {
  const port = Number(process.env.PORT || 4173)
  createServer(async (req, res) => {
    if (!['/', '/index.html'].includes(req.url?.split('?')[0])) {
      res.writeHead(404).end()
      return
    }
    try {
      const page = await bundle()
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(page)
    } catch (err) {
      console.error(err)
      res.writeHead(500).end('Build error. Check your terminal.')
    }
  }).listen(port, '127.0.0.1', () => console.log('Open http://127.0.0.1:' + port))
}
