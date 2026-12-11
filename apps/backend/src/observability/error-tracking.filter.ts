import { ArgumentsHost, Catch, HttpException } from "@nestjs/common";
import { BaseExceptionFilter } from "@nestjs/core";
import { captureError } from "./error-tracking";

/** Reports unexpected errors (non-HTTP exceptions and 5xx) and then lets Nest answer exactly as it did before. */
@Catch()
export class ErrorTrackingFilter extends BaseExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    if (status >= 500) captureError(exception, { source: "http" });
    super.catch(exception, host);
  }
}
