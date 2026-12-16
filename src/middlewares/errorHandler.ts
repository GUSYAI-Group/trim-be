import { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/AppError';
import { sendError } from '../utils/response';
import { env } from '../config/env';

export function notFoundHandler(req: Request, res: Response): Response {
  return sendError(res, `Route ${req.method} ${req.originalUrl} not found`, 404);
}

export function errorHandler(
  err: any,
  _req: Request,
  res: Response,
  _next: NextFunction
): Response {
  if (err instanceof AppError) {
    return sendError(res, err.message, err.statusCode, err.errors);
  }

  console.error('[Unhandled Error]', err);

  // Map common PostgreSQL constraint/input errors to clear 4xx responses
  if (err?.code === '23505') {
    return sendError(res, 'Data duplikat: nilai unik sudah digunakan di database', 409);
  }
  if (err?.code === '23503') {
    return sendError(res, 'Data masih terhubung dengan relasi lain di database', 409);
  }
  if (err?.code === '23502' || err?.code === '23514' || err?.code === '22P02') {
    return sendError(res, 'Format data tidak valid atau field wajib belum lengkap', 400);
  }

  return sendError(
    res,
    env.nodeEnv === 'production' ? 'Internal Server Error' : err?.message || 'Internal Server Error',
    500
  );
}

