import type { FastifyInstance } from 'fastify';
import { SecretRedactor } from '@myaioffice/core';
import { ZodError, type ZodTypeAny, type z } from 'zod';

const errorRedactor = new SecretRedactor();

/** HTTP error carrying explicit status code and structured error code for JSON serialization. */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function notFoundError(message: string): HttpError {
  return new HttpError(404, 'NotFound', message);
}

export function conflictError(message: string): HttpError {
  return new HttpError(409, 'Conflict', message);
}

export function badRequestError(message: string, details?: unknown): HttpError {
  return new HttpError(400, 'BadRequest', message, details);
}

export function isSqliteConstraintError(
  error: unknown,
  constraintKind: 'UNIQUE' | 'FOREIGN KEY',
): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.message.toUpperCase().includes(`${constraintKind} CONSTRAINT FAILED`);
}

export function parseBody<T extends ZodTypeAny>(schema: T, body: unknown): z.output<T> {
  if (body === null) {
    throw badRequestError('Request body must be a JSON object');
  }
  return schema.parse(body ?? {});
}

export function parseQuery<T extends ZodTypeAny>(schema: T, query: unknown): z.output<T> {
  return schema.parse(query ?? {});
}

/**
 * Registers consistent JSON error serialization across all daemon REST routes
 * for Zod validation errors (400), HttpErrors (4xx), PolicyDeniedError (403),
 * and SQLite constraint errors (409/400).
 */
export function installRouteErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.status(400).send({
        error: 'ValidationError',
        message: 'Request validation failed',
        issues: error.issues,
      });
    }

    if (error instanceof HttpError) {
      return reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
    }

    if (error instanceof Error && error.name === 'PolicyDeniedError') {
      const decision = (error as { decision?: unknown }).decision;
      return reply.status(403).send({
        error: 'PolicyDenied',
        message: error.message,
        ...(decision !== undefined ? { decision } : {}),
      });
    }

    const fastifyStatus = (error as { statusCode?: unknown } | null)?.statusCode;
    if (typeof fastifyStatus === 'number' && fastifyStatus >= 400 && fastifyStatus < 500) {
      return reply.status(fastifyStatus).send({
        error: fastifyStatus === 400 ? 'BadRequest' : 'HttpError',
        message: error instanceof Error ? error.message : 'Request failed',
      });
    }

    if (isSqliteConstraintError(error, 'UNIQUE')) {
      return reply.status(409).send({
        error: 'Conflict',
        message: 'Resource already exists',
      });
    }

    if (isSqliteConstraintError(error, 'FOREIGN KEY')) {
      return reply.status(400).send({
        error: 'BadRequest',
        message: 'Referenced resource does not exist',
      });
    }

    const rawMessage = error instanceof Error ? error.message : 'Internal server error';
    const safeMessage = errorRedactor.redact(rawMessage);
    let safeLogPayload: unknown;
    if (error instanceof Error) {
      safeLogPayload = { name: error.name, message: safeMessage };
    } else {
      try {
        safeLogPayload = errorRedactor.redactValue(error);
      } catch {
        safeLogPayload = errorRedactor.redact(String(error));
      }
    }
    request.log?.error?.(safeLogPayload);
    return reply.status(500).send({
      error: 'InternalServerError',
      message: safeMessage,
    });
  });
}
