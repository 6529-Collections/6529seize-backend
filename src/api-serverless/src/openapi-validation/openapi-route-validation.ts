import {
  loadOpenApiValidators,
  openApiOperationContracts,
  openApiPropertyNames
} from '@/api/generated/routes/openapi-operation-contracts';
import { createOpenApiValidation } from '@/api/openapi-validation/openapi-validation';

/** The contract checks the generated routes use, bound to the generated spec data. */
export const { openApiOperation, runOpenApiOperation, runOpenApiRawOperation } =
  createOpenApiValidation({
    contracts: openApiOperationContracts,
    propertyNames: openApiPropertyNames,
    loadValidators: loadOpenApiValidators
  });
