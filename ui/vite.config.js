import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
export default defineConfig({
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  // Keep the font license in standalone reports, including after CSS minification.
  plugins: [
    {
      name: 'embed-font-license',
      enforce: 'post',
      generateBundle(_, bundle) {
        const css = bundle['app.css']
        if (!css || css.type !== 'asset') this.error('Missing Studio stylesheet')
        const license = readFileSync(
          new URL('./node_modules/@fontsource-variable/dm-sans/LICENSE', import.meta.url),
          'utf8',
        )
        css.source += '\n/*!\n' + license + '\n*/'
      },
    },
  ],
  build: {
    lib: { entry: 'src/main.tsx', formats: ['es'], fileName: () => 'app.js', cssFileName: 'app' },
    rollupOptions: { output: { inlineDynamicImports: true } },
    minify: 'esbuild',
  },
})
