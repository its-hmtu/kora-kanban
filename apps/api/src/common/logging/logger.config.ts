import { randomUUID } from 'node:crypto';
import type { Params } from 'nestjs-pino';
import { redactUrl } from './redact-url';

/**
 * JSON logs everywhere except development (pretty) and test (silent). Modules pass NODE_ENV from
 * `APP_CONFIG` (`LoggerModule.forRootAsync`).
 */
export function buildLoggerParams(
  nodeEnv: string | undefined,
  stream?: { write(s: string): void },
): Params {
  return {
    pinoHttp: {
      level: nodeEnv === 'test' ? 'silent' : 'info',
      genReqId: (req) => {
        const header = req.headers['x-request-id'];
        return (Array.isArray(header) ? header[0] : header) || randomUUID();
      },
      // Runs on pino-http's serialized request. Route params would repeat secret path segments
      // (e.g. the invitation token), and the (redacted) `url` already carries the path. The web
      // invite page's URL (with its token) arrives as `Referer`; `headers` is the live request's
      // object, so it is copied rather than changed.
      wrapSerializers: true,
      serializers: {
        req: (req: { url?: string; params?: unknown; headers?: Record<string, unknown> }) => {
          if (typeof req.url === 'string') req.url = redactUrl(req.url);
          const referer = req.headers?.referer;
          if (typeof referer === 'string') {
            req.headers = { ...req.headers, referer: redactUrl(referer) };
          }
          delete req.params;
          return req;
        },
      },
      redact: {
        paths: [
          'req.headers.cookie',
          'req.headers.authorization',
          'req.headers["x-csrf-token"]',
          'res.headers["set-cookie"]',
        ],
      },
      ...(nodeEnv === 'development' && !stream
        ? { transport: { target: 'pino-pretty', options: { singleLine: true } } }
        : {}),
      ...(stream ? { stream } : {}),
    },
  };
}
