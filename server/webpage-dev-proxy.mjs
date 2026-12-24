import { serveWebPageProxy } from './webpage-api.mjs';

function attachWebPageMiddlewares(middlewares) {
  middlewares.use('/api/web-page', async (req, res) => {
    await serveWebPageProxy(req, res);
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
