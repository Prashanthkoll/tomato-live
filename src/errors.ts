import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function formatErrorBody(
  code: string,
  message: string,
  requestId: string,
  details?: unknown,
) {
  return {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      requestId,
    },
  };
}

export function handleError(
  err: FastifyError | AppError | ZodError | Error,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (err instanceof AppError) {
    return reply
      .status(err.statusCode)
      .send(formatErrorBody(err.code, err.message, request.id, err.details));
  }

  if (err instanceof ZodError) {
    return reply.status(400).send(
      formatErrorBody("VALIDATION_ERROR", "Invalid request input", request.id, {
        issues: err.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
          code: i.code,
        })),
      }),
    );
  }

  const fastifyErr = err as FastifyError;
  if (fastifyErr.validation) {
    return reply
      .status(400)
      .send(formatErrorBody("VALIDATION_ERROR", fastifyErr.message, request.id, fastifyErr.validation));
  }

  const statusCode = fastifyErr.statusCode && fastifyErr.statusCode >= 400 ? fastifyErr.statusCode : 500;
  if (statusCode >= 500) {
    request.log.error({ err }, "Unhandled server error");
  }

  return reply
    .status(statusCode)
    .send(
      formatErrorBody(
        statusCode === 404
          ? "NOT_FOUND"
          : statusCode === 400
            ? "BAD_REQUEST"
            : statusCode === 429
              ? "RATE_LIMITED"
              : "INTERNAL_ERROR",
        statusCode >= 500 ? "Internal server error" : err.message,
        request.id,
      ),
    );
}
