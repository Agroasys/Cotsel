/** SPDX-License-Identifier: Apache-2.0 */
import type { Server } from 'node:http';
import { Logger } from './logging/logger';

/** Stop intake before draining. A forced exit preserves committed signing fences. */
export function createGatewayShutdown(options: {
  server: Server;
  stopBackground(): void;
  stopCommands(): Promise<void>;
  closeDependencies(): Promise<void>;
  timeoutMs?: number;
  exit?: (code: number) => void;
}) {
  let stopping = false;
  const exit = options.exit ?? process.exit;
  return async (signal: string, exitCode = 0): Promise<void> => {
    if (stopping) return;
    stopping = true;
    Logger.info('Shutting down dashboard gateway', { signal });
    const httpClosed = new Promise<void>((resolve, reject) => {
      options.server.close((error) => (error ? reject(error) : resolve()));
    });
    const deadline = setTimeout(() => {
      Logger.error('Gateway drain deadline exceeded; signing evidence remains quarantined');
      options.server.closeAllConnections();
      exit(1);
    }, options.timeoutMs ?? 20_000);
    deadline.unref();
    try {
      options.stopBackground();
      await Promise.all([httpClosed, options.stopCommands()]);
      await options.closeDependencies();
      clearTimeout(deadline);
      exit(exitCode);
    } catch (error) {
      Logger.error('Gateway shutdown failed', error);
      clearTimeout(deadline);
      exit(1);
    }
  };
}
