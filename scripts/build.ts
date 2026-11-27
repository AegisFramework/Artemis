/**
 * Bundle Artemis into dist/: the ES module (`artemis.js`, what `import`
 * gets) and the browser script (`artemis.browser.js`, which puts `Artemis`
 * on `window`), each minified with a linked source map. The declarations
 * come from `bun run build:types`. Runs the same on every system: no shell
 * commands, so it works on Windows too.
 */

const BUNDLES = [
  {
    entry: './src/index.ts',
    name: 'artemis',
    format: 'esm',
  },
  {
    entry: './src/browser.ts',
    name: 'artemis.browser',
    format: 'iife',
  },
] as const;

for (const bundle of BUNDLES) {
  const result = await Bun.build({
    entrypoints: [bundle.entry],
    outdir: './dist',
    target: 'browser',
    format: bundle.format,
    minify: true,
    sourcemap: 'linked',
    naming: `${bundle.name}.[ext]`,
  });

  if (!result.success) {
    for (const message of result.logs) {
      console.error(message);
    }

    process.exit(1);
  }

  for (const output of result.outputs) {
    console.log(`${output.path.replace(`${process.cwd()}/`, '')}  ${(output.size / 1024).toFixed(1)} KB`);
  }
}
