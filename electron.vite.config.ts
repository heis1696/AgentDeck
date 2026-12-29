import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { resolve } from 'path'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'out/main',
      rollupOptions: {
        plugins: [{ name: 'native-billing-reader', generateBundle() {
          const file = resolve(__dirname, 'src/main/billing-native.cjs')
          this.addWatchFile(file)
          this.emitFile({ type: 'asset', fileName: 'billing-native.cjs', source: readFileSync(file) })
          const reactUmd = resolve(__dirname, 'node_modules/react/umd/react.production.min.js')
          const reactDomUmd = resolve(__dirname, 'node_modules/react-dom/umd/react-dom.production.min.js')
          this.emitFile({ type: 'asset', fileName: 'preview-vendor/react.production.min.js', source: readFileSync(reactUmd) })
          this.emitFile({ type: 'asset', fileName: 'preview-vendor/react-dom.production.min.js', source: readFileSync(reactDomUmd) })
        } }],
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          bootstrap: resolve(__dirname, 'src/main/bootstrap.ts'),
          'sidecar-server': resolve(__dirname, 'src/main/sidecar-server.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'out/preload',
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') }
      }
    }
  },
  renderer: {
    root: 'src/renderer',
    plugins: [react()],
    build: {
      outDir: 'out/renderer',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          widget: resolve(__dirname, 'src/renderer/widget.html')
        }
      }
    }
  }
})
