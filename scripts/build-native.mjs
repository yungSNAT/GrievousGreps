/**
 * Builds the gg-* binaries that trail commands run into `bin/`, each reporting
 * this build's `trail --version` (src/util/gg-binary.ts refuses any other).
 * Run it after `npm run build`; it needs cargo. The release workflow passes
 * `--target <triple>`; CARGO_TARGET_DIR is honoured.
 *
 * gg-docs only: no trail command runs gg-query or gg-index yet, and gg-bench
 * is a benchmark. A binary added here needs the same version attribute.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NATIVE = ['gg-docs'];

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const at = process.argv.indexOf('--target');
const target = at === -1 ? [] : [process.argv[at + 1]];
const exe = process.platform === 'win32' ? '.exe' : '';
const version = execFileSync(process.execPath, [join(root, 'dist', 'bin', 'trail.js'), '--version'], { encoding: 'utf8' }).trim();

mkdirSync(join(root, 'bin'), { recursive: true });
for (const name of NATIVE) {
  const crate = join(root, 'rust', name);
  execFileSync('cargo', ['build', '--release', '--locked', ...target.flatMap((t) => ['--target', t])], { // NOSONAR: the person's own cargo, found through PATH on purpose
    cwd: crate,
    stdio: 'inherit',
    env: { ...process.env, GG_BUILD_VERSION: version },
  });
  const out = resolve(crate, process.env.CARGO_TARGET_DIR || 'target');
  copyFileSync(join(out, ...target, 'release', name + exe), join(root, 'bin', name + exe));
  console.log(`built bin/${name}${exe} (${version})`);
}
