import { createServer } from 'node:http';

/** Read-only discovery. Credentials and financial requests stay with the original cohort's HTTPS origin. */
export function createContractCohortRoutingServer(directory) {
  return createServer((request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('content-type', 'application/json');
    response.setHeader('x-content-type-options', 'nosniff');
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405, { allow: 'GET, HEAD' });
      response.end(
        JSON.stringify({
          error:
            'Read-only cohort discovery; submit authorized actions to the original cohort origin',
        }),
      );
      return;
    }
    if (request.url === '/v1/intake') {
      response.writeHead(503);
      response.end(JSON.stringify({ error: 'new_trade_intake_stopped' }));
      return;
    }
    const match =
      /^\/v1\/cohorts\/([1-9][0-9]*)\/(0x[0-9a-fA-F]{40})\/trades\/((?:0|[1-9][0-9]*))$/.exec(
        request.url ?? '',
      );
    try {
      if (!match) throw new Error('Original cohort identity is required');
      const route = directory.routeExistingTrade({
        chainId: Number(match[1]),
        contractAddress: match[2],
        tradeId: match[3],
      });
      response.writeHead(200);
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify(route));
    } catch {
      response.writeHead(404);
      response.end(JSON.stringify({ error: 'original_cohort_unavailable' }));
    }
  });
}
