export class AppError extends Error {
  constructor(status, message, { retryAfterSeconds } = {}) {
    super(message)
    this.name = 'AppError'
    this.status = status
    this.retryAfterSeconds = retryAfterSeconds
  }
}