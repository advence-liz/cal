import { spawn as spawnProcess } from 'node:child_process';
import { createHash } from 'node:crypto';

const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(value);
const unavailable = () => Object.assign(Error('System credential storage is unavailable.'), { code: 'credential_store_unavailable' });

export function createCredentials({ platform = process.platform, spawn = spawnProcess } = {}) {
  async function execute(operation, origin, token) {
    if (!['darwin', 'linux'].includes(platform) || (operation === 'save' && !validToken(token))) throw unavailable();
    const service = `moyu-calendar-${createHash('sha256').update(origin).digest('hex')}`;
    const mac = platform === 'darwin';
    const command = mac ? 'security' : 'secret-tool';
    const attributes = ['service', service, 'account', 'cli'];
    const args = mac ? ['-i'] : operation === 'save' ? ['store', '--label', 'Moyu Calendar CLI', ...attributes] : [operation === 'load' ? 'lookup' : 'clear', ...attributes];
    const action = operation === 'save' ? 'add-generic-password -U' : operation === 'load' ? 'find-generic-password' : 'delete-generic-password';
    const input = mac ? `${action} -a cli -s ${service}${operation === 'save' ? ` -w ${token}` : operation === 'load' ? ' -w' : ''}\n` : operation === 'save' ? token : '';
    const { code, output } = await new Promise((resolve, reject) => {
      let child, timer, settled = false, bytes = 0;
      const chunks = [];
      const fail = () => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        child?.kill('SIGKILL');
        reject(unavailable());
      };
      try { child = spawn(command, args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch { reject(unavailable()); return; }
      timer = setTimeout(fail, 20000);
      child.on('error', fail);
      child.stdin.on('error', fail);
      child.stdout.on('error', fail);
      child.stderr.on('error', fail);
      child.stdout.on('data', chunk => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > 4096) { fail(); return; }
        chunks.push(Buffer.from(chunk));
      });
      child.stderr.resume();
      child.on('close', code => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        resolve({ code, output: Buffer.concat(chunks).toString('utf8') });
      });
      try { child.stdin.end(input); } catch { fail(); }
    });
    if (code === (mac ? 44 : 1) && operation === 'load') return null;
    if (code !== 0) throw unavailable();
    if (operation !== 'load') return;
    const value = output.replace(/[\r\n]+$/, '');
    if (!validToken(value)) throw unavailable();
    return value;
  }
  return {
    load: origin => execute('load', origin),
    save: (origin, token) => execute('save', origin, token),
    remove: origin => execute('remove', origin),
  };
}
