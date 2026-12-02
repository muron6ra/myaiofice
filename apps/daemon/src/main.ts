import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonServer, type DaemonServerHandle } from './server.js';

export const DAEMON_VERSION = '0.1.0';

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }

  try {
    const resolvedEntry = realpathSync(path.resolve(entry));
    const resolvedSelf = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedEntry === resolvedSelf;
  } catch {
    return false;
  }
}

/** Boots the local MyAiOffice daemon CLI server and installs SIGINT/SIGTERM graceful shutdown. */
export async function main(): Promise<DaemonServerHandle> {
  const handle = await createDaemonServer({ logger: true });
  let port: number;
  try {
    const started = await handle.start();
    port = started.port;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  const { host } = handle.context.config;

  console.log(`MyAiOffice daemon listening on http://${host}:${port}`);
  console.log(`MyAiOffice WebSocket stream ready at ws://${host}:${port}/ws`);

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down MyAiOffice daemon...`);

    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);

    void handle
      .close()
      .then(() => {
        process.exitCode = 0;
      })
      .catch((error) => {
        console.error('Error during daemon shutdown:', error);
        process.exitCode = 1;
      });
  };

  const onSigInt = () => shutdown('SIGINT');
  const onSigTerm = () => shutdown('SIGTERM');

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  return handle;
}

if (isExecutedDirectly()) {
  void main().catch((error) => {
    console.error('Failed to start MyAiOffice daemon:', error);
    process.exitCode = 1;
  });
}
