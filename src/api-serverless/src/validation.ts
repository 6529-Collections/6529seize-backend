import * as Joi from 'joi';
import { BadRequestException } from '@/exceptions';
import { normalizeJoiPath } from '@/api/openapi-validation/openapi-joi-rules';

/**
 * A 400 from request validation. It is a BadRequestException with the same
 * name and message, so callers and the error body see no difference. It also
 * carries Joi's error type and the normalized path (never the value, the
 * message or Joi's `context`), so the OpenAPI contract checks can tell it
 * apart from business-rule 400s.
 */
export class RequestValidationException extends BadRequestException {
  declare readonly joiType: string;
  declare readonly joiPath: string;

  constructor(message: string, joiType: string, joiPath: string) {
    super(message);
    this.name = 'BadRequestException';
    // Not enumerable, so anything serializing the error sees exactly what a
    // BadRequestException gives.
    Object.defineProperties(this, {
      joiType: { value: joiType, enumerable: false },
      joiPath: { value: joiPath, enumerable: false }
    });
  }
}

export function getValidatedByJoiOrThrow<T>(
  objToValidate: unknown,
  schema: Joi.ObjectSchema<T>
): T {
  const { error, value } = schema.validate(objToValidate);
  if (error) {
    const detail = error.details?.[0];
    const type = detail?.type ?? 'unknown';
    throw new RequestValidationException(
      error.message,
      type,
      normalizeJoiPath(type, detail?.path)
    );
  }
  return value;
}
