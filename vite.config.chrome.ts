import { resolve } from 'node:path';
import { mergeConfig, defineConfig } from 'vite';
import { crx, type ManifestV3Export } from '@crxjs/vite-plugin';
import zip from 'vite-plugin-zip-pack';
import baseConfig, { baseManifest, baseBuildOptions } from './vite.config.base.ts'

const releaseDir = resolve(import.meta.dirname, 'release');

/** Test builds must never overwrite the unpacked install in dist_chrome. QK_OUT_DIR overrides (relative to repo root). */
export function outDirFor(mode: string, override = process.env.QK_OUT_DIR): string {
  if (override) return resolve(import.meta.dirname, override);
  return resolve(import.meta.dirname, mode === 'test' ? 'dist_chrome_test' : 'dist_chrome');
}

export default defineConfig(({ mode }) => {
  const outDir = outDirFor(mode);
  return mergeConfig(baseConfig, {
    plugins: [
      crx({
        manifest: {
          ...baseManifest,
          background: {
            service_worker: 'src/pages/background/index.ts',
            type: 'module'
          },
        } as ManifestV3Export,
        browser: 'chrome',
        contentScripts: {
          injectCss: true,
        }
      }),
      // An overridden output folder is test-only and must not replace the release zip.
      mode === 'production' && !process.env.QK_OUT_DIR && zip({
        inDir: outDir,
        outDir: releaseDir,
        outFileName: 'quickkee.zip',
      }),
    ],
    build: {
      ...baseBuildOptions,
      outDir,
      rolldownOptions: {
        // Runtime-opened pages are not referenced by manifest.json, so @crxjs
        // needs explicit HTML inputs to include them in the build.
        input: {
          offscreen: resolve(import.meta.dirname, 'src/pages/offscreen/index.html'),
          welcome: resolve(import.meta.dirname, 'src/pages/welcome/index.html'),
        },
      },
    },
  });
})
