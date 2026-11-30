/**
 * Error Handler Module
 *
 * Provides retry logic with exponential backoff, S3 error classification,
 * and per-file error isolation for resilient sync operations.
 */

import { logger } from './logger';

/**
 * S3ErrorType enum - classifies S3 errors for appropriate handling
 */
export enum S3ErrorType {
  AUTH = 'AUTH',
  BUCKET_NOT_FOUND = 'BUCKET_NOT_FOUND',
  RATE_LIMIT = 'RATE_LIMIT',
  NETWORK = 'NETWORK',
  NOT_FOUND = 'NOT_FOUND',
  UNKNOWN = 'UNKNOWN',
}

/**
 * ErrorClassification - result of classifying an S3 error
 */
export interface ErrorClassification {
  type: S3ErrorType;
  message: string;
  retryable: boolean;
}

export class AndroidDownloadError extends Error {}

/**
 * Classifies S3 errors into known types with appropriate messages
 *
 * @param error - Error object from S3 operation
 * @returns Classification with type, message, and retryability
 */
export function classifyS3Error(error: any): ErrorClassification {
  if (error instanceof AndroidDownloadError) {
    return { type: S3ErrorType.UNKNOWN, message: error.message, retryable: false };
  }
  // Auth errors (ERRH-02)
  if (
    error.name === 'AccessDenied' ||
    error.name === 'InvalidAccessKeyId' ||
    error.name === 'SignatureDoesNotMatch' ||
    error.$metadata?.httpStatusCode === 403
  ) {
    return {
      type: S3ErrorType.AUTH,
      // Keep the S3 code: SignatureDoesNotMatch with correct keys points at a transport problem.
      message: `Authentication failed (${error.Code || error.name || 'HTTP 403'}). Check your credentials in settings.`,
      retryable: false,
    };
  }

  // Bucket not found (ERRH-03)
  if (
    error.name === 'NoSuchBucket' ||
    (error.$metadata?.httpStatusCode === 404 && error.message?.includes('bucket'))
  ) {
    return {
      type: S3ErrorType.BUCKET_NOT_FOUND,
      message: "Bucket does not exist. Create it in QConsole.",
      retryable: false,
    };
  }

  // Rate limit (ERRH-04)
  if (
    error.$metadata?.httpStatusCode === 429 ||
    error.name === 'SlowDown' ||
    error.name === 'Throttling' ||
    error.name?.includes('Throttl')
  ) {
    return {
      type: S3ErrorType.RATE_LIMIT,
      message: 'Rate limited by QStorage. Will retry automatically.',
      retryable: true,
    };
  }

  // Network errors
  if (
    error.name === 'NetworkError' ||
    error.code === 'ECONNREFUSED' ||
    error.code === 'ETIMEDOUT' ||
    error.code === 'ENOTFOUND' ||
    error.message?.toLowerCase().includes('fetch failed') ||
    error.message?.toLowerCase().includes('network')
  ) {
    // Keep the transport's own reason (e.g. "net::ERR_CONNECTION_RESET"):
    // on mobile there is no console to find it otherwise.
    const detail = error.name === 'NetworkError' && error.message ? ` (${error.message.replace(/^Network error:\s*/, '')})` : '';
    return {
      type: S3ErrorType.NETWORK,
      message: `Network error${detail}. Check your internet connection.`,
      retryable: true,
    };
  }

  // Not found (file-level 404)
  if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) {
    return {
      type: S3ErrorType.NOT_FOUND,
      message: 'File not found on remote.',
      retryable: false,
    };
  }

  // Unknown error
  return {
    type: S3ErrorType.UNKNOWN,
    message: error.message || 'Unknown error',
    retryable: true,
  };
}

/**
 * Returns actionable user guidance for a given error type
 *
 * @param errorType - The classified error type
 * @returns User-friendly guidance message
 */
export function getActionableMessage(errorType: S3ErrorType): string {
  switch (errorType) {
    case S3ErrorType.AUTH:
      return 'Open Settings to check your Access Key ID and Secret Access Key.';
    case S3ErrorType.BUCKET_NOT_FOUND:
      return 'Visit QConsole to create the bucket, then update Bucket name in settings.';
    case S3ErrorType.RATE_LIMIT:
      return 'Too many requests. The plugin will retry automatically.';
    case S3ErrorType.NETWORK:
      return 'Check your internet connection and try again.';
    case S3ErrorType.NOT_FOUND:
      return 'The file may have been deleted on another device.';
    case S3ErrorType.UNKNOWN:
      return 'Try again. If the problem persists, check the developer console for details.';
  }
}

/** Default first retry delay; doubles per attempt. Tests lower it to stay fast. */
export const retryDefaults = { baseDelay: 1000 };

/**
 * RetryOptions - configuration for retry behavior
 */
export interface RetryOptions {
  maxRetries?: number;
  baseDelay?: number;
  onRetry?: (attempt: number, error: any) => void;
}

/**
 * Executes a function with exponential backoff retry logic (ERRH-01)
 *
 * @param fn - Async function to execute
 * @param options - Retry configuration (maxRetries: 3, baseDelay: 1000ms)
 * @returns Result of successful execution
 * @throws Last error if all retries exhausted or error is non-retryable
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options?: RetryOptions
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 3;
  const baseDelay = options?.baseDelay ?? retryDefaults.baseDelay;
  const onRetry = options?.onRetry;

  let lastError: any;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      lastError = error;

      // Classify error to check if retryable
      const classification = classifyS3Error(error);

      // If not retryable, throw immediately
      if (!classification.retryable) {
        logger.error('Non-retryable error:', classification.type, error);
        throw error;
      }

      // If this was the last attempt, throw
      if (attempt >= maxRetries) {
        logger.error('Max retries exhausted:', classification.type, error);
        throw error;
      }

      // Calculate delay with exponential backoff: 1s, 2s, 4s
      const delay = baseDelay * Math.pow(2, attempt);

      // Call retry callback if provided
      if (onRetry) {
        onRetry(attempt + 1, error);
      }

      logger.warn(
        `Retry ${attempt + 1}/${maxRetries} after ${delay}ms:`,
        classification.type,
        classification.message
      );

      // Wait before retrying
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  // Should never reach here, but TypeScript needs it
  throw lastError;
}

/**
 * FileTask - a file operation with error isolation
 */
export interface FileTask<T> {
  path: string;
  fn: () => Promise<T>;
}

/**
 * FileError - per-file error record
 */
export interface FileError {
  path: string;
  error: string;
  errorType: S3ErrorType;
}

/**
 * IsolatedExecutionResult - result of executing tasks with error isolation
 */
export interface IsolatedExecutionResult<T> {
  results: T[];
  errors: FileError[];
}

/**
 * Executes multiple file operations with error isolation (ERRH-05)
 *
 * Each task is wrapped with retry logic. Individual failures do not block other tasks.
 *
 * @param tasks - Array of file operations to execute
 * @returns Successful results and per-file errors
 */
export async function executeWithIsolatedErrors<T>(
  tasks: FileTask<T>[]
): Promise<IsolatedExecutionResult<T>> {
  const results: T[] = [];
  const errors: FileError[] = [];

  for (const task of tasks) {
    try {
      // Wrap each task with retry logic (3 retries)
      const result = await withRetry(task.fn);
      results.push(result);
    } catch (error: any) {
      // Classify the error
      const classification = classifyS3Error(error);

      // Log with full details (ERRH-07)
      logger.error(classification.type, task.path, error);

      // Record the error
      errors.push({
        path: task.path,
        error: classification.message,
        errorType: classification.type,
      });

      // Continue with next task (error isolation)
    }
  }

  return { results, errors };
}
