import { Response } from 'express';

/*
 * A raw route's response is typed by the body of its one documented 2xx.
 * These send the other answers some routes have always given, unchanged.
 */

/** Sends `{"error": "..."}` with the status, as `res.status(n).json(...)`. */
export function sendJsonError(
  res: Response,
  status: number,
  error: string
): void {
  res.status(status).json({ error });
}

/** Sends plain text with the status, as `res.status(n).send(text)`. */
export function sendText(res: Response, status: number, text: string): void {
  res.status(status).send(text);
}
