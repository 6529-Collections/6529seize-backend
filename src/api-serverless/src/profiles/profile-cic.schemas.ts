import * as Joi from 'joi';
import { ApiCicStatementGroup } from '@/api/generated/models/ApiCicStatementGroup';
import { ApiCreateProfileCicStatement } from '@/api/generated/models/ApiCreateProfileCicStatement';
import { MAX_CIC_STATEMENT_COMMENT_LENGTH } from '@/cic/cic-statement-validation';

/**
 * The shape of a new CIC statement, as POST /profiles/:identity/cic/statements
 * takes it. The identity mirror checks profile documents' statements with it
 * too, before the checks in `src/cic/cic-statement-validation.ts`.
 */
export const ApiCreateOrUpdateProfileCicStatementSchema: Joi.ObjectSchema<ApiCreateProfileCicStatement> =
  Joi.object({
    statement_group: Joi.string()
      .valid(...Object.values(ApiCicStatementGroup))
      .required(),
    statement_type: Joi.string().required().min(1).max(250),
    statement_comment: Joi.string()
      .max(MAX_CIC_STATEMENT_COMMENT_LENGTH)
      .allow(null)
      .optional()
      .default(null),
    statement_value: Joi.string().min(1).max(2048).required()
  });
