// Shared by dev-memory.mjs and smoke-test.mjs: boots a throwaway in-memory
// MongoDB and a Next.js dev server pointed at it.
import { spawn, spawnSync } from 'node:child_process';
import { MongoMemoryServer } from 'mongodb-memory-server';

export const DEV_ENV = {
  MONGODB_DB: 'geotracker',
  JWT_SECRET: 'local-development-secret-not-for-production-use',
};

export async function startLocalServer({ port, stdio = 'inherit', env: overrides = {} }) {
  const mongo = await MongoMemoryServer.create();
  const env = {
    ...process.env,
    ...DEV_ENV,
    ...overrides,
    MONGODB_URI: mongo.getUri(),
  };
  // Next 16.4 stops headless dev servers with an upgrade nudge when it detects
  // an AI agent, which exits when stdin/stdout aren't a TTY. Spawn it as a
  // regular non-interactive process so local test servers start reliably.
  for (const name of [
    'AGENT',
    'AI_AGENT',
    'OPENCODE_CLIENT',
    'CURSOR_TRACE_ID',
    'CURSOR_AGENT',
    'GEMINI_CLI',
    'CODEX_SANDBOX',
    'CODEX_CI',
    'CODEX_THREAD_ID',
    'ANTIGRAVITY_AGENT',
    'AUGMENT_AGENT',
    'CLAUDECODE',
    'CLAUDE_CODE',
    'CLAUDE_CODE_IS_COWORK',
    'REPL_ID',
    'COPILOT_MODEL',
    'COPILOT_ALLOW_ALL',
    'COPILOT_GITHUB_TOKEN',
  ]) {
    delete env[name];
  }
  const next = spawn(`npx next dev --port ${Number(port)}`, {
    env,
    stdio,
    shell: true,
  });
  // With piped output (used to keep smoke-test output quiet), drain it so
  // Next never blocks on a full pipe. `stdio: 'ignore'` breaks Next on Windows.
  next.stdout?.resume();
  next.stderr?.resume();

  let stopped = false;
  const stop = async () => {
    if (stopped) {
      return;
    }
    stopped = true;
    // `shell: true` wraps Next in a shell on Windows, so kill the whole tree.
    if (process.platform === 'win32') {
      // Synchronous: callers exit right after stop(), which would otherwise
      // cut the kill short and leave the dev server running.
      spawnSync('taskkill', ['/pid', String(next.pid), '/T', '/F']);
    } else {
      next.kill('SIGTERM');
    }
    await mongo.stop();
  };

  return {
    mongoUri: mongo.getUri(),
    baseUrl: `http://localhost:${port}`,
    stop,
  };
}

export async function waitUntilReady(baseUrl, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(baseUrl);
      if (response.ok) {
        return;
      }
    } catch {
      // Not listening yet.
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Server at ${baseUrl} did not start in time`);
}
