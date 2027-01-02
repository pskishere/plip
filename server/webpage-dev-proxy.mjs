import { serveWebPageProxy } from './webpage-api.mjs';
import { serveWebSearchProxy } from './web-search-api.mjs';

function attachWebPageMiddlewares(middlewares) {
  middlewares.use('/api/web-page', async (req, res) => {
    await serveWebPageProxy(req, res);
  });
  middlewares.use('/api/web-search', async (req, res) => {
    await serveWebSearchProxy(req, res, { allowPrivateHosts: true });
  });
}

export function webPageDevProxy() {
  return {
    name: 'plip-web-page-dev-proxy',
    configureServer(server) {
      attachWebPageMiddlewares(server.middlewares);
    },
    configurePreviewServer(server) {
      attachWebPageMiddlewares(server.middlewares);
    },
  };
}
