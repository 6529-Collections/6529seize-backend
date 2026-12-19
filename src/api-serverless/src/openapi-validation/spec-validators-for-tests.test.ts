import { existsSync, readdirSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, {
  type NextFunction,
  type Request,
  type Response
} from 'express';
import {
  openApiOperationContracts,
  openApiPropertyNames
} from '@/api/generated/routes/openapi-operation-contracts';
import { createOpenApiValidation } from '@/api/openapi-validation/openapi-validation';
import type { OpenApiValidationSettings } from '@/api/openapi-validation/openapi-validation-config';
import {
  type OpenApiReportSink,
  OpenApiValidationReporter
} from '@/api/openapi-validation/openapi-validation-reporter';
import * as directories from '@/api/openapi-validation/spec-validators-directory-for-tests';
import { specValidatorSet } from '@/api/openapi-validation/spec-validators-for-tests';

// Its response module (`{ muted: boolean }`) needs nothing from `./runtime`
// to load, so the walk for unlisted keys is the first to require it: the
// case that failed while the helper removed its folder on return.
const OPERATION = 'getIdentityMuteState';

describe('specValidatorSet', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps the generated modules on disk after it returns', () => {
    const made = jest.spyOn(directories, 'newSpecValidatorsDirectory');
    specValidatorSet([OPERATION]);
    const directory = made.mock.results[0]?.value as string;
    expect(existsSync(directory)).toBe(true);
    expect(readdirSync(directory)).toEqual(
      expect.arrayContaining(['runtime.js', `${OPERATION}.response.js`])
    );
  });

  it('walks a response for keys the spec does not list after it returns', () => {
    const validators = specValidatorSet([OPERATION]).load(
      'response',
      OPERATION
    );
    expect(validators.k?.({ muted: true })).toEqual([]);
    expect(validators.k?.({ muted: true, not_in_spec: 1 })).toEqual([
      '/not_in_spec'
    ]);
  });

  // Their paths declare the parameters once, for every operation on them.
  it.each(['blockProfile', 'unblockProfile', 'hideDrop', 'updateMentionAlias'])(
    'builds %s with the parameters its path item declares',
    (operationId) => {
      const set = specValidatorSet([operationId]);
      const request = set.load('request', operationId);
      expect(typeof request.p).toBe('function');
      expect(typeof set.load('response', operationId).r).toBe('function');
    }
  );

  it('reports an unlisted response key through validation, as a route test runs it', async () => {
    const logs: { event: string; fields: Record<string, unknown> }[] = [];
    const sink: OpenApiReportSink = {
      log: (event, fields) => logs.push({ event, fields }),
      info: () => undefined,
      emf: () => undefined,
      sentry: () => undefined,
      now: () => 0
    };
    const settings: OpenApiValidationSettings = {
      mode: 'log',
      responseSampleRate: 1
    };
    const validation = createOpenApiValidation({
      contracts: { [OPERATION]: openApiOperationContracts[OPERATION] },
      propertyNames: openApiPropertyNames,
      loadValidators: () => specValidatorSet([OPERATION]),
      reporter: new OpenApiValidationReporter(sink),
      settings: () => settings,
      unlistedKeysEnabled: () => true
    });
    const app = express();
    app.get(
      '/identities/:id/mute',
      validation.openApiOperation(OPERATION),
      (req: Request, res: Response, next: NextFunction) => {
        validation
          .runOpenApiOperation(req, res, () => ({
            muted: false,
            not_in_spec: 1
          }))
          .catch(next);
      }
    );
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(
        `http://127.0.0.1:${port}/identities/someone/mute`
      );
      expect(await response.json()).toEqual({ muted: false, not_in_spec: 1 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(logs).toEqual([
      {
        event: 'openapi_unlisted_response_keys',
        fields: expect.objectContaining({
          operationId: OPERATION,
          status: 200,
          paths: ['/not_in_spec']
        })
      }
    ]);
  });
});
