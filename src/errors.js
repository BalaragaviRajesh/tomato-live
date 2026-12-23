'use strict';
// One error type for the whole API. The error handler in app.js turns it into
// { "error": { "code", "message", "details"?, "request_id" } }.
class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const bad = (message, details) => new AppError(400, 'VALIDATION_ERROR', message, details);
const notFound = (what) => new AppError(404, 'NOT_FOUND', `${what} not found`);
const forbidden = (message = 'You are not allowed to do this') => new AppError(403, 'FORBIDDEN', message);
const conflict = (code, message, details) => new AppError(409, code, message, details);

module.exports = { AppError, bad, notFound, forbidden, conflict };
