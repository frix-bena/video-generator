import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binExt = process.platform === 'win32' ? '.cmd' : '';
const tsxBin = path.join(rootDir, 'node_modules', '.bin', `tsx${binExt}`);
const viteBin = path.join(rootDir, 'node_modules', '.bin', `vite${binExt}`);

const port = process.env.PORT || '3001';

const children = [];
let shuttingDown = false;

function startProcess(label, command, args, extraEnv = {}) {
  const child = spawn(command, args, {
    cwd: rootDir,
    env: { ...process.env, ...extraEnv },
    stdio: ['inherit', 'pipe', 'pipe'],
  });

  const prefixStream = (stream, target) => {
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        target.write(`[${label}] ${line}\n`);
      }
    });
    stream.on('end', () => {
      if (buffer) target.write(`[${label}] ${buffer}\n`);
    });
  };

  if (child.stdout) prefixStream(child.stdout, process.stdout);
  if (child.stderr) prefixStream(child.stderr, process.stderr);

  child.on('error', (err) => {
    console.error(`[${label}] Failed to start: ${err.message}`);
    shutdown(1);
  });

  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      console.error(`[${label}] Exited unexpectedly (${reason}). Stopping dev environment...`);
      shutdown(code && code !== 0 ? code : 1);
    }
  });

  children.push(child);
  return child;
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  for (const child of children) {
    if (!child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already-exited child
      }
    }
  }

  setTimeout(() => {
    for (const child of children) {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
    process.exit(exitCode);
  }, 1500).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

console.log(`[dev] Starting Express backend (PORT=${port}) and Vite frontend concurrently...`);
startProcess('server', tsxBin, ['server/index.ts'], { PORT: port });
startProcess('vite', viteBin, []);
