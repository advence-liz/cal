import express from 'express';

// Legacy browser fixtures model a static origin with same-origin API routing.
// Production never mounts this adapter; split.test.mjs also tests two real servers.
export function testSite(api, staticDir) {
  const site = express();
  site.use((req, res, next) => {
    if (/^\/api(?:\/|$)/.test(req.path) || ['/mcp', '/health', '/account-config.json'].includes(req.path)) return api(req, res, next);
    next();
  });
  site.use(express.static(staticDir));
  site.use(api);
  return site;
}
