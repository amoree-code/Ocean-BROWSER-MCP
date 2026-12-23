// A throwaway headless Chrome with a temporary profile (never the owner's browser) and the server
// under test attached to it. Outside test/ so that `node --test` does not run it as a test.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
export const CHROME = process.env.CHROME_PATH ?? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome'].find(existsSync);
export const NO_CHROME = !CHROME && 'Chrome is not installed';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// `serve(request, response)` answers the page requests; `extra` adds environment variables.
export async function session({ shared, serve, extra = {} }) {
  const run = mkdtempSync('/tmp/obm-'); // short: a Unix socket path has a length limit
  const dir = (name) => {
    const full = path.join(run, name);
    mkdirSync(full, { mode: 0o700 });
    return full;
  };
  const profile = dir('profile');
  const env = { ...process.env, XDG_RUNTIME_DIR: dir('run'), OCEAN_BROWSER_STATE_DIR: dir('state'), OCEAN_BROWSER_SHARED: shared ? '1' : '0', CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1', ...extra };
  const web = http.createServer(serve).listen(0, '127.0.0.1');
  await new Promise((resolve) => web.once('listening', resolve));
  const url = `http://127.0.0.1:${web.address().port}/`;
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--no-first-run', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 150 && !existsSync(path.join(profile, 'DevToolsActivePort')); i += 1) await pause(100);
  const server = spawn(process.execPath, [CLI, '--userDataDir', profile], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let buffer = '';
  server.stdout.setEncoding('utf8').on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const each of lines) {
      const message = JSON.parse(each);
      waiting.get(message.id)?.(message.result ?? { isError: true, content: [{ text: JSON.stringify(message.error) }] });
    }
  });
  let id = 0;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      id += 1;
      waiting.set(id, resolve);
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const call = async (name, args) => {
    const result = await rpc('tools/call', { name, arguments: args });
    return { error: Boolean(result.isError), text: result.content.map((item) => item.text ?? '').join('\n'), content: result.content };
  };
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  return {
    call,
    url,
    async open(query = '') {
      const { text } = await call('new_page', { url: url + query });
      const pageId = Number(text.match(/^(\d+): .*\[selected\]/m)[1]);
      const snapshot = (await call('take_snapshot', { pageId })).text;
      const uid = (name) => snapshot.match(new RegExp(`uid=(\\S+) \\S+ "${name}"`))[1];
      return { pageId, uid, click: (name) => call('click', { pageId, uid: uid(name) }) };
    },
    async close() {
      server.kill();
      spawnSync(process.execPath, [CLI, 'stop'], { env });
      const gone = new Promise((resolve) => chrome.once('exit', resolve));
      chrome.kill();
      await gone;
      web.close();
      rmSync(run, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
