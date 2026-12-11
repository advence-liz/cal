import { copyFile, mkdir, readFile, readdir, mkdtemp, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = ['index.html', 'styles.css', 'app.js', 'lunar.js', 'icon.svg', 'license.json'];

export async function buildMinitool(dest) {
  await mkdir(dest, { recursive: true });
  for (const file of ['index.html', 'styles.css']) await copyFile(join(root, 'minitool', file), join(dest, file));
  await copyFile(join(root, 'vendor/lunar.js'), join(dest, 'lunar.js'));
  await copyFile(join(root, 'icon.svg'), join(dest, 'icon.svg'));
  await writeFile(join(dest, 'license.json'), JSON.stringify({
    name: 'lunar-javascript', license: 'MIT', text: await readFile(join(root, 'vendor/LICENSE-lunar'), 'utf8'),
  }, null, 2));
  const snapshots = {};
  for (const file of (await readdir(join(root, 'data'))).filter(file => /^holidays-\d{4}\.json$/.test(file)).sort()) {
    const data = JSON.parse(await readFile(join(root, 'data', file), 'utf8'));
    if (data.days.length) snapshots[file.slice(9, 13)] = data.days;
  }
  await build({
    absWorkingDir: root, entryPoints: ['minitool/main.js'], outfile: join(dest, 'app.js'),
    define: { MOYU_HOLIDAYS: JSON.stringify(snapshots) },
    bundle: true, format: 'iife', target: ['chrome61', 'ios18.4', 'es2017'], legalComments: 'none',
    minify: true, logLevel: 'silent',
  });
}

export async function packageMinitool(dest, archive) {
  await buildMinitool(dest);
  await promisify(execFile)('zip', ['-q', archive, ...files], { cwd: dest, timeout: 30000 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dest = await mkdtemp(join(tmpdir(), 'moyu-minitool-'));
  const directory = join(dest, 'package');
  const archive = join(dest, 'moyu-calendar.zip');
  await packageMinitool(directory, archive);
  console.log(JSON.stringify({ directory, archive }));
}
