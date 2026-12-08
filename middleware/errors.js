const { fromRequest, translate } = require('../services/language');

/** An error with an HTTP status, a stable machine code, and a message safe to show to users. */
class HttpError extends Error {
  /** `details`: extra facts the screen needs to explain the error (sent as error.details). */
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Every error is written out here, with its message in the app's language. The code never changes. */
const sendError = (req, res, status, code, message, details) =>
  res.status(status).json({ error: { code, message: translate(fromRequest(req), message), ...(details ? { details } : {}) } });

function notFound(req, res) {
  sendError(req, res, 404, 'NOT_FOUND', 'Not found.');
}

// Express recognises an error handler by its four arguments.
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (err instanceof HttpError) {
    return sendError(req, res, err.status, err.code, err.message, err.details);
  }
  if (err.type === 'entity.parse.failed') {
    return sendError(req, res, 400, 'INVALID_JSON', 'Request body is not valid JSON.');
  }
  if (err.type === 'entity.too.large') {
    return sendError(req, res, 413, 'BODY_TOO_LARGE', 'Request body is too large.');
  }
  // Unknown failure: log the detail, never send it to the client.
  console.error(`[error] ${req.method} ${req.path}:`, err);
  sendError(req, res, 500, 'INTERNAL', 'Something went wrong. Please try again.');
}

module.exports = { HttpError, notFound, errorHandler, sendError };
