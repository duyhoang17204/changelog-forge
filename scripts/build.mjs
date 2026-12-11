import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { build } from 'esbuild';

const check = process.argv.includes('--check');
const { outputFiles } = await build({
  entryPoints: ['src/cli.ts', 'src/action.ts'],
  outdir: 'dist',
  target: 'node22',
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
});

for (const { path, contents } of outputFiles) {
  if (!check) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
    continue;
  }
  const existing = readFileSync(path, { throwIfNoEntry: false });
  if (!existing?.equals(contents)) {
    console.error(`dist/${basename(path)} needs to be rebuilt with npm run build.`);
    process.exitCode = 1;
  }
}
