export class AppError extends Error {
  constructor(statusCode, code, message, details = []) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', details = []) {
    super(404, 'NOT_FOUND', message, details);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends AppError {
  constructor(code, message, details = []) {
    super(409, code, message, details);
    this.name = 'ConflictError';
  }
}

export class BadRequestError extends AppError {
  constructor(code, message, details = []) {
    super(400, code, message, details);
    this.name = 'BadRequestError';
  }
}

// 402: the request is fine, but the company's subscription does not cover it (expired, a feature
// outside the plan, or a quota already used up). Distinct from 403 so the frontend can show an
// "upgrade / renew your plan" prompt instead of a permission error.
export class PaymentRequiredError extends AppError {
  constructor(code, message, details = []) {
    super(402, code, message, details);
    this.name = 'PaymentRequiredError';
  }
}
