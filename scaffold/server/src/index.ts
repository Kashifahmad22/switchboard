import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { ensureIndexes } from './store.js';
import { webhookRouter } from './webhook.js';
import { graderRouter } from './grader.js';
import { authRouter } from './auth.js';
import { apiRouter } from './api.js';
import { attachWebSockets } from './ws.js';
import { startWorker } from './outbound.js';
import { getRedis } from './redis.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

let ready = false;
app.get('/healthz', (_req, res) => {
  res.status(ready ? 200 : 503).json({ ok: ready });
});

app.use(webhookRouter); // raw body: must come before any JSON parser
app.use(graderRouter);
app.use(authRouter);
app.use(apiRouter);

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.type === 'entity.parse.failed') return void res.status(400).json({ error: 'body is not JSON' });
  console.error(err);
  if (!res.headersSent) res.status(500).json({ error: 'internal error' });
});

process.on('unhandledRejection', (e) => console.error('unhandled rejection', e));

const server = createServer(app);
attachWebSockets(server);

async function boot() {
  // Ready only once MongoDB and Redis answer; the check waits on /healthz.
  for (;;) {
    try {
      await ensureIndexes();
      await getRedis().ping();
      break;
    } catch (e) {
      console.error('waiting for MongoDB/Redis:', (e as Error).message);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  startWorker();
  ready = true;
  console.log('ready');
}

server.listen(config.port, () => {
  console.log(`server on http://localhost:${config.port}`);
  boot();
});
