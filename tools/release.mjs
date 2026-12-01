// One-command release:
//   node tools/release.mjs patch        1.0.0 -> 1.0.1   (also: minor, major, or an exact 1.2.3)
//   node tools/release.mjs patch --push  ...and push main + the new tag to GitHub (remote "origin")
//   node tools/release.mjs --dry-run     run the checks and build the zip, change nothing
//
// Steps: clean-tree check -> tests -> version bump in manifest.json -> package zip ->
//        git commit + tag vX.Y.Z -> (optional) push.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const push = args.includes('--push');
const bump = args.find((a) => !a.startsWith('--')) || (dryRun ? null : 'patch');

const run = (cmd, cmdArgs, opts = {}) =>
  execFileSync(cmd, cmdArgs, { cwd: root, stdio: opts.capture ? 'pipe' : 'inherit', encoding: 'utf8' });
const git = (...a) => run('git', a, { capture: true }).trim();
const step = (msg) => console.log(`\n▶ ${msg}`);
const fail = (msg) => { console.error(`\n✖ ${msg}`); process.exit(1); };

// ---- 1. preconditions --------------------------------------------------------------
step('Checking the working tree');
const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
if (!dryRun && branch !== 'main') fail(`Releases are made from "main" (you are on "${branch}").`);
const dirty = git('status', '--porcelain');
if (!dryRun && dirty) fail(`Commit or stash these changes first:\n${dirty}`);
console.log(`branch ${branch}${dirty ? ' (uncommitted changes, dry run)' : ', clean'}`);

// ---- 2. tests ----------------------------------------------------------------------
step('Running tests');
const tests = readdirSync(join(root, 'test')).filter((f) => f.endsWith('.test.js')).map((f) => join('test', f));
try {
  run(process.execPath, ['--test', ...tests]);
} catch {
  fail('Tests failed. Nothing was changed.');
}

// ---- 3. version --------------------------------------------------------------------
const manifestPath = join(root, 'manifest.json');
const manifestText = readFileSync(manifestPath, 'utf8');
const current = JSON.parse(manifestText).version;
let next = current;
if (bump) {
  const [ma, mi, pa] = current.split('.').map(Number);
  if (bump === 'major') next = `${ma + 1}.0.0`;
  else if (bump === 'minor') next = `${ma}.${mi + 1}.0`;
  else if (bump === 'patch') next = `${ma}.${mi}.${pa + 1}`;
  else if (/^\d+\.\d+\.\d+$/.test(bump)) next = bump;
  else fail(`Unknown version "${bump}". Use patch, minor, major or e.g. 1.2.3.`);
  const newer = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
  if (!newer(next, current)) fail(`New version ${next} must be higher than ${current} (the store rejects re-used versions).`);
  if (git('tag', '--list', `v${next}`)) fail(`Tag v${next} already exists.`);
}
step(dryRun ? `Version ${current} (dry run, not changed)` : `Version ${current} → ${next}`);
if (!dryRun) writeFileSync(manifestPath, manifestText.replace(/("version"\s*:\s*")[^"]+(")/, `$1${next}$2`));

// ---- 4. package --------------------------------------------------------------------
step('Building the store zip');
try {
  run(process.execPath, [join('tools', 'package.mjs')]);
} catch {
  if (!dryRun) writeFileSync(manifestPath, manifestText); // undo the bump
  fail('Packaging failed. The version bump was undone.');
}

if (dryRun) {
  console.log('\n✔ Dry run complete. Nothing was committed.');
  process.exit(0);
}

// ---- 5. commit + tag ---------------------------------------------------------------
step(`Committing and tagging v${next}`);
git('add', 'manifest.json');
git('commit', '-q', '-m', `Release v${next}`);
git('tag', '-a', `v${next}`, '-m', `Release v${next}`);
console.log(`commit ${git('rev-parse', '--short', 'HEAD')}, tag v${next}`);

// ---- 6. push (optional) ------------------------------------------------------------
if (push) {
  step('Pushing to GitHub');
  const remotes = git('remote').split('\n');
  if (!remotes.includes('origin')) fail('No "origin" remote yet. Create the GitHub repo first; the release is committed and tagged locally.');
  run('git', ['push', 'origin', 'main', '--follow-tags']);
}

console.log(`\n✔ Released v${next}: dist/live-translate-for-youtube-${next}.zip`);
if (!push) console.log('  Push later with: git push origin main --follow-tags');
console.log('  Upload the zip in the Chrome Web Store dashboard (or with the store upload step once it is set up).');
