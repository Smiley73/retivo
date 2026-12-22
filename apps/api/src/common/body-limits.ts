// Request-body size limits. Parsing runs ahead of authentication, so these bound what any caller can make the API parse.
import { PayloadTooLargeException, type INestApplication } from '@nestjs/common';
import {
  json,
  Router,
  urlencoded,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

const GENERAL_BODY_LIMIT_BYTES = 100 * 1024;
const PUSH_BODY_LIMIT_BYTES = 5 * 1024 * 1024;

// The exact method and path the web client sends; other spellings Express routes to the handler get the general limit.
function isPushRequest(req: Request): boolean {
  return req.method === 'POST' && req.path === '/api/v1/sync/push';
}

function limitedTo(limit: number): RequestHandler {
  return Router().use(
    json({ limit }),
    urlencoded({ extended: true, limit }),
    // The parsers skip other content types, so those are refused on their declared length. It runs after them because a
    // parser reads a body off the socket before refusing it.
    (req, _res, next) => {
      next(Number(req.headers['content-length']) > limit ? new PayloadTooLargeException() : undefined);
    },
  );
}

/** Registers every body-size limit and body parser; a larger body is a 413. */
export function registerBodyLimits(app: INestApplication): void {
  const general = limitedTo(GENERAL_BODY_LIMIT_BYTES);
  const push = limitedTo(PUSH_BODY_LIMIT_BYTES);
  app.use((req: Request, res: Response, next: NextFunction) =>
    (isPushRequest(req) ? push : general)(req, res, next),
  );
}
