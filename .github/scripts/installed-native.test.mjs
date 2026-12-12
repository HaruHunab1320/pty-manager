// Run outside the checkout against the bare installed package in both formats.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
for (const format of ['require', 'import']) {
  test(`${format}: installed package spawns a native PTY`, async () => {
    const entry = format === 'require' ? require.resolve('pty-manager')
      : fileURLToPath(import.meta.resolve('pty-manager'));
    const installed = new URL('./node_modules/pty-manager/dist/', import.meta.url);
    assert.equal(entry, fileURLToPath(new URL(format === 'require' ? 'index.js' : 'index.mjs', installed)));
    assert.equal(require.resolve('pty-manager/worker'), fileURLToPath(new URL('pty-worker.js', installed)));
    const { PTYSession, ShellAdapter } = format === 'require'
      ? require('pty-manager') : await import('pty-manager');
    const marker = 'ci-native-pty';
    const adapter = new ShellAdapter({ shell: process.execPath });
    adapter.getArgs = () => ['-e', 'process.stdout.write(process.argv[1])', marker];
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const session = new PTYSession(adapter, {
      name: 'installed-synthetic', type: 'shell', inheritProcessEnv: false,
    }, logger, false);
    let output = '';
    let timer;
    session.on('output', chunk => { output += chunk; });
    try {
      const exited = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('native PTY exit deadline')), 5000);
        session.once('exit', resolve);
        session.once('error', reject);
      });
      const [, code] = await Promise.all([session.start(), exited]);
      assert.equal(code, 0);
      assert.equal(output, marker);
    } finally {
      clearTimeout(timer);
      if (session.status !== 'stopped' && session.status !== 'error') session.kill('SIGKILL');
    }
  });
}
