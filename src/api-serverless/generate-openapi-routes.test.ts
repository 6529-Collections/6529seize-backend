import * as fc from 'fast-check';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import {
  generateOpenApiRouteFiles,
  OpenApiDocument,
  routerAuthOfSecurity
} from './generate-openapi-routes';

const SECURITY_OF_AUTH = {
  required: [{ bearerAuth: [] }],
  optional: [{ bearerAuth: [] }, {}],
  none: []
};

/** Gives each opted-in operation without `security` the one its auth needs. */
function withDocumentedAuth(document: OpenApiDocument): OpenApiDocument {
  const paths = Object.fromEntries(
    Object.entries(document.paths ?? {}).map(([path, item]) => [
      path,
      Object.fromEntries(
        Object.entries(item).map(([method, operation]) => [
          method,
          Array.isArray(operation) ||
          operation?.security ||
          !operation?.['x-6529-router']
            ? operation
            : {
                ...operation,
                security:
                  SECURITY_OF_AUTH[operation['x-6529-router'].auth ?? 'none']
              }
        ])
      )
    ])
  );
  return { ...document, paths };
}

function getFile(document: OpenApiDocument, relativePath: string): string {
  const file = generateOpenApiRouteFiles(withDocumentedAuth(document)).find(
    (candidate) => candidate.relativePath === relativePath
  );
  if (!file) {
    throw new Error(`Generated file ${relativePath} not found`);
  }
  return file.content;
}

describe('generateOpenApiRouteFiles', () => {
  it('permits documented headers while preserving Express request header access', () => {
    const document: OpenApiDocument = {
      paths: {
        '/private-records/{id}': {
          patch: {
            operationId: 'patchPrivateRecord',
            'x-6529-router': {
              enabled: true,
              auth: 'required',
              handler: {
                import: '@/api/private-records',
                name: 'handlePatchPrivateRecord'
              }
            },
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                schema: { type: 'string' }
              },
              {
                name: 'If-Match',
                in: 'header',
                required: true,
                schema: { type: 'string' }
              }
            ],
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/ApiPrivateRecord' }
                  }
                }
              }
            }
          }
        }
      }
    };
    expect(getFile(document, 'openapi-generated.routes.ts')).toContain(
      'handlePatchPrivateRecord(req)'
    );
    expect(getFile(document, 'operations.ts')).not.toContain('"If-Match"');
  });

  it('resolves component parameter refs', () => {
    const document: OpenApiDocument = {
      components: {
        parameters: {
          PasswordHeader: {
            name: 'x-6529-auth',
            in: 'header',
            schema: { type: 'string' }
          },
          PageParam: {
            name: 'page',
            in: 'query',
            schema: { type: 'integer' }
          }
        }
      },
      paths: {
        '/memes_lite': {
          get: {
            operationId: 'getMemesLite',
            'x-6529-router': {
              enabled: true,
              auth: 'none',
              handler: {
                import: '@/api/memes/memes-lists.handlers',
                name: 'handleGetMemesLite'
              }
            },
            parameters: [
              { $ref: '#/components/parameters/PasswordHeader' },
              { $ref: '#/components/parameters/PageParam' }
            ],
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/ApiMemesLitePage' }
                  }
                }
              }
            }
          }
        }
      }
    };
    expect(getFile(document, 'openapi-generated.routes.ts')).toContain(
      'handleGetMemesLite(req)'
    );
    const operations = getFile(document, 'operations.ts');
    expect(operations).toContain('"page"?: number;');
    expect(operations).not.toContain('"x-6529-auth"');
  });

  it('fails when a parameter ref does not resolve to a parameter', () => {
    const document: OpenApiDocument = {
      paths: {
        '/memes_lite': {
          get: {
            operationId: 'getMemesLite',
            'x-6529-router': {
              enabled: true,
              auth: 'none',
              handler: {
                import: '@/api/memes/memes-lists.handlers',
                name: 'handleGetMemesLite'
              }
            },
            parameters: [{ $ref: '#/components/parameters/Missing' }],
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/ApiMemesLitePage' }
                  }
                }
              }
            }
          }
        }
      }
    };
    expect(() => getFile(document, 'operations.ts')).toThrow(
      'Cannot generate route for getMemesLite: parameter $ref #/components/parameters/Missing does not resolve to a parameter'
    );
  });
  it('generates typed route wiring only for opted-in operations', () => {
    const document: OpenApiDocument = {
      paths: {
        '/v2/drops': {
          get: {
            operationId: 'getDropsV2',
            'x-6529-router': {
              enabled: true,
              auth: 'optional',
              handler: {
                import: '@/api/drops/get-drops-v2.handler',
                name: 'handleGetDropsV2'
              }
            },
            parameters: [
              {
                name: 'parent_drop_id',
                in: 'query',
                schema: { type: 'string' }
              },
              {
                name: 'page',
                in: 'query',
                schema: { type: 'integer', format: 'int64' }
              },
              {
                name: 'page_size',
                in: 'query',
                schema: { type: 'integer', format: 'int64' }
              }
            ],
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: {
                      $ref: '#/components/schemas/ApiDropV2PageWithoutCount'
                    }
                  }
                }
              }
            }
          }
        },
        '/v2/drops/{id}': {
          get: {
            operationId: 'getDropV2ById',
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/ApiDropAndWave' }
                  }
                }
              }
            }
          }
        }
      }
    };

    const routes = getFile(document, 'openapi-generated.routes.ts');
    const operations = getFile(document, 'operations.ts');

    expect(routes).toContain("router.get(\n  '/v2/drops'");
    expect(routes).toContain('maybeAuthenticatedUser()');
    expect(routes).toContain(
      "import { handleGetDropsV2 } from '@/api/drops/get-drops-v2.handler';"
    );
    expect(routes).not.toContain('/v2/drops/:id');
    expect(operations).toContain('export interface GetDropsV2Query');
    expect(operations).toContain('"parent_drop_id"?: string;');
    expect(operations).toContain('"page_size"?: number;');
    expect(operations).toContain(
      'export type GetDropsV2Response = ApiDropV2PageWithoutCount;'
    );
    expect(operations).not.toContain('GetDropsV2Handler');
  });

  it('can isolate operation type imports into stable merge groups', () => {
    const response = {
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/ApiWave' }
        }
      }
    };
    const document: OpenApiDocument = {
      paths: {
        '/v2/waves': {
          get: {
            operationId: 'getWavesV2',
            'x-6529-router': {
              enabled: true,
              handler: {
                import: '@/api/waves/waves-v2.handlers',
                name: 'handleGetWavesV2'
              }
            },
            responses: { '200': response }
          }
        },
        '/v3/waves/{wave_id}': {
          get: {
            operationId: 'getWaveHubV3',
            'x-6529-router': {
              enabled: true,
              typeImportGroup: 'competitions-v3',
              handler: {
                import: '@/api/competitions/competitions-v3.handlers',
                name: 'handleGetWaveHubV3'
              }
            },
            responses: { '200': response }
          }
        }
      }
    };

    const routes = getFile(document, 'openapi-generated.routes.ts');

    expect(routes).toContain(
      "import { GetWavesV2Request, GetWavesV2Response } from './operations';"
    );
    expect(routes).toContain(
      "import { GetWaveHubV3Request, GetWaveHubV3Response } from './operations';"
    );
  });

  it('generates required auth and path params', () => {
    const document: OpenApiDocument = {
      paths: {
        '/v2/drops/{id}': {
          get: {
            operationId: 'getDropV2ById',
            'x-6529-router': {
              enabled: true,
              auth: 'required',
              handler: {
                import: '@/api/drops/get-drop-v2-by-id.handler',
                name: 'getDropV2ByIdHandler'
              }
            },
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                schema: { type: 'string' }
              }
            ],
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/ApiDropAndWave' }
                  }
                }
              }
            }
          }
        }
      }
    };

    const routes = getFile(document, 'openapi-generated.routes.ts');
    const operations = getFile(document, 'operations.ts');

    expect(routes).toContain("router.get(\n  '/v2/drops/:id'");
    expect(routes).toContain('needsAuthenticatedUser()');
    expect(operations).toContain('export interface GetDropV2ByIdPathParams');
    expect(operations).toContain('"id": string;');
  });

  it('registers static routes before parameterized siblings', () => {
    const response = {
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/ApiWaveMentionSearchResult' }
        }
      }
    };
    const document: OpenApiDocument = {
      paths: {
        '/v2/waves/{waveId}/mention-search': {
          get: {
            operationId: 'searchWaveMentions',
            'x-6529-router': {
              enabled: true,
              handler: {
                import: '@/api/waves/wave-mention-search.handler',
                name: 'handleSearchWaveMentions'
              }
            },
            responses: { '200': response }
          }
        },
        '/v2/waves/mention-search': {
          get: {
            operationId: 'searchDraftWaveMentions',
            'x-6529-router': {
              enabled: true,
              handler: {
                import: '@/api/waves/wave-mention-search.handler',
                name: 'handleSearchDraftWaveMentions'
              }
            },
            responses: { '200': response }
          }
        }
      }
    };

    const routes = getFile(document, 'openapi-generated.routes.ts');

    expect(routes.indexOf("'/v2/waves/mention-search'")).toBeLessThan(
      routes.indexOf("'/v2/waves/:waveId/mention-search'")
    );
  });

  it('generates array response types', () => {
    const document: OpenApiDocument = {
      paths: {
        '/v2/drops/{id}/metadata': {
          get: {
            operationId: 'getDropV2MetadataById',
            'x-6529-router': {
              enabled: true,
              auth: 'optional',
              handler: {
                import: '@/api/drops/get-drop-v2-metadata-by-id.handler',
                name: 'handleGetDropV2MetadataById'
              }
            },
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                schema: { type: 'string' }
              }
            ],
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: {
                      type: 'array',
                      items: {
                        $ref: '#/components/schemas/ApiDropMetadataV2'
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    };

    const operations = getFile(document, 'operations.ts');

    expect(operations).toContain(
      "import { ApiDropMetadataV2 } from '@/api/generated/models/ApiDropMetadataV2';"
    );
    expect(operations).toContain(
      'export type GetDropV2MetadataByIdResponse = ApiDropMetadataV2[];'
    );
  });

  it('types an inline primitive or primitive array response', () => {
    const operation = (
      operationId: string,
      schema: Record<string, unknown>
    ) => ({
      operationId,
      'x-6529-router': {
        enabled: true,
        auth: 'none' as const,
        handler: {
          import: '@/api/rep-categories/rep-categories.handlers',
          name: `handle${operationId}`
        }
      },
      security: [],
      responses: {
        '200': { content: { 'application/json': { schema } } }
      }
    });
    const document: OpenApiDocument = {
      paths: {
        '/rep/categories': {
          get: operation('searchRepCategories', {
            type: 'array',
            maxItems: 10,
            items: { type: 'string' }
          })
        },
        '/rep/categories/availability': {
          get: operation('checkRepCategoryAvailability', {
            type: 'boolean',
            example: true
          })
        },
        '/rep/categories/count': {
          get: operation('countRepCategories', {
            type: 'integer',
            nullable: true
          })
        },
        '/rep/categories/scores': {
          get: operation('getRepCategoryScores', {
            type: 'array',
            items: { type: 'number', nullable: true }
          })
        }
      }
    };

    const operations = getFile(document, 'operations.ts');

    expect(operations).toContain(
      'export type SearchRepCategoriesResponse = string[];'
    );
    expect(operations).toContain(
      'export type CheckRepCategoryAvailabilityResponse = boolean;'
    );
    expect(operations).toContain(
      'export type CountRepCategoriesResponse = number | null;'
    );
    expect(operations).toContain(
      'export type GetRepCategoryScoresResponse = (number | null)[];'
    );
    expect(operations).not.toContain('@/api/generated/models/');
  });

  it('keeps a route raw when its 200 documents CSV next to an inline JSON primitive', () => {
    const document: OpenApiDocument = {
      paths: {
        '/rep/categories/export': {
          get: {
            operationId: 'exportRepCategories',
            'x-6529-router': {
              enabled: true,
              auth: 'none' as const,
              handler: {
                import: '@/api/rep-categories/rep-categories.handlers',
                name: 'handleExportRepCategories'
              }
            },
            security: [],
            responses: {
              '200': {
                content: {
                  'application/json': { schema: { type: 'string' } },
                  'text/csv': { schema: { type: 'string' } }
                }
              }
            }
          }
        }
      }
    };

    const routes = getFile(document, 'openapi-generated.routes.ts');

    expect(routes).toContain(
      [
        '    await runOpenApiRawOperation(req, res, () =>',
        '      handleExportRepCategories(req, res)',
        '    );'
      ].join('\n')
    );
  });

  it.each([
    ['an inline enum', { type: 'string', enum: ['REP', 'NIC'] }],
    ['an inline object', { type: 'object', properties: {} }],
    [
      'an inline array of objects',
      { type: 'array', items: { type: 'object' } }
    ],
    ['an inline composed schema', { oneOf: [{ type: 'string' }] }]
  ])('refuses %s 200 response, which needs a model', (_, schema) => {
    const document: OpenApiDocument = {
      paths: {
        '/rep/categories': {
          get: {
            operationId: 'searchRepCategories',
            'x-6529-router': {
              enabled: true,
              auth: 'none' as const,
              handler: {
                import: '@/api/rep-categories/rep-categories.handlers',
                name: 'handleSearchRepCategories'
              }
            },
            security: [],
            responses: {
              '200': { content: { 'application/json': { schema } } }
            }
          }
        }
      }
    };

    expect(() => getFile(document, 'operations.ts')).toThrow(
      'Cannot generate route for searchRepCategories'
    );
  });

  it('types a named primitive or primitive array response without a model import', () => {
    const operation = (operationId: string, schemaName: string) => ({
      operationId,
      'x-6529-router': {
        enabled: true,
        auth: 'none' as const,
        handler: {
          import: '@/api/rep-categories/rep-categories.handlers',
          name: `handle${operationId}`
        }
      },
      security: [],
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: { $ref: `#/components/schemas/${schemaName}` }
            }
          }
        }
      }
    });
    const document: OpenApiDocument = {
      paths: {
        '/rep/categories': {
          get: operation('searchRepCategories', 'ApiRepCategoryNames')
        },
        '/rep/categories/availability': {
          get: operation(
            'checkRepCategoryAvailability',
            'ApiRepCategoryAvailability'
          )
        },
        '/rep/categories/count': {
          get: operation('countRepCategories', 'ApiRepCategoryCount')
        },
        '/rep/categories/top': {
          get: operation('getTopRepCategories', 'ApiRepCategoryKind')
        },
        '/rep/categories/note': {
          get: operation('getRepCategoryNote', 'ApiRepCategoryNote')
        },
        '/rep/categories/notes': {
          get: operation('getRepCategoryNotes', 'ApiRepCategoryNotes')
        },
        '/rep/categories/either': {
          get: operation('getRepCategoryEither', 'ApiRepCategoryEither')
        }
      },
      components: {
        schemas: {
          ApiRepCategoryNames: { type: 'array', items: { type: 'string' } },
          ApiRepCategoryAvailability: { type: 'boolean' },
          ApiRepCategoryCount: { type: 'integer' },
          ApiRepCategoryKind: { type: 'string', enum: ['REP', 'NIC'] },
          ApiRepCategoryNote: { type: 'string', nullable: true },
          ApiRepCategoryNotes: {
            type: 'array',
            nullable: true,
            items: { type: 'string', nullable: true }
          },
          ApiRepCategoryEither: {
            type: 'string',
            oneOf: [{ format: 'date' }, { format: 'uuid' }]
          }
        }
      }
    };

    const operations = getFile(document, 'operations.ts');

    expect(operations).toContain(
      'export type SearchRepCategoriesResponse = string[];'
    );
    expect(operations).toContain(
      'export type CheckRepCategoryAvailabilityResponse = boolean;'
    );
    expect(operations).toContain(
      'export type CountRepCategoriesResponse = number;'
    );
    expect(operations).not.toContain('models/ApiRepCategoryNames');
    expect(operations).not.toContain('models/ApiRepCategoryAvailability');
    expect(operations).not.toContain('models/ApiRepCategoryCount');
    expect(operations).toContain(
      'export type GetRepCategoryNoteResponse = string | null;'
    );
    expect(operations).toContain(
      'export type GetRepCategoryNotesResponse = (string | null)[] | null;'
    );
    // A string enum or a composed schema has a generated model, so it is
    // still imported.
    expect(operations).toContain(
      "import { ApiRepCategoryKind } from '@/api/generated/models/ApiRepCategoryKind';"
    );
    expect(operations).toContain(
      "import { ApiRepCategoryEither } from '@/api/generated/models/ApiRepCategoryEither';"
    );
  });

  it('generates request body model types for json body refs', () => {
    const document: OpenApiDocument = {
      paths: {
        '/v2/waves/{id}/metadata': {
          post: {
            operationId: 'createWaveMetadata',
            'x-6529-router': {
              enabled: true,
              auth: 'required',
              handler: {
                import: '@/api/waves/waves-v2.handlers',
                name: 'handleCreateWaveMetadata'
              }
            },
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                schema: { type: 'string' }
              }
            ],
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    $ref: '#/components/schemas/ApiCreateWaveMetadataRequest'
                  }
                }
              }
            },
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: {
                      $ref: '#/components/schemas/ApiWaveMetadata'
                    }
                  }
                }
              }
            }
          }
        }
      }
    };

    const routes = getFile(document, 'openapi-generated.routes.ts');
    const operations = getFile(document, 'operations.ts');

    expect(routes).toContain("router.post(\n  '/v2/waves/:id/metadata'");
    expect(routes).toContain('needsAuthenticatedUser()');
    expect(operations).toContain(
      "import { ApiCreateWaveMetadataRequest } from '@/api/generated/models/ApiCreateWaveMetadataRequest';"
    );
    expect(operations).toContain(
      'export type CreateWaveMetadataResponse = ApiWaveMetadata;'
    );
    expect(operations).toContain(
      [
        'export type CreateWaveMetadataRequest = Request<',
        '  CreateWaveMetadataPathParams,',
        '  ApiResponse<CreateWaveMetadataResponse>,',
        '  ApiCreateWaveMetadataRequest,'
      ].join('\n')
    );
  });

  it('types an inline empty-object response without a model import', () => {
    const operation = (
      operationId: string,
      schema: Record<string, unknown>
    ) => ({
      operationId,
      'x-6529-router': {
        enabled: true,
        auth: 'required' as const,
        handler: {
          import: '@/api/waves/wave-writes.handlers',
          name: `handle${operationId}`
        }
      },
      responses: {
        '200': { content: { 'application/json': { schema } } }
      }
    });
    const document: OpenApiDocument = {
      paths: {
        '/waves/{id}/mute': {
          post: operation('muteWave', {
            type: 'object',
            additionalProperties: false
          }),
          delete: operation('unmuteWave', {
            type: 'object',
            properties: {},
            additionalProperties: false,
            nullable: true
          })
        }
      }
    };

    const operations = getFile(document, 'operations.ts');

    expect(operations).toContain(
      'export type MuteWaveResponse = Record<string, never>;'
    );
    expect(operations).toContain(
      'export type UnmuteWaveResponse = Record<string, never> | null;'
    );
    expect(operations).not.toContain('@/api/generated/models/');
  });

  it('still needs a model for an inline object that may hold something', () => {
    const route = (schema: Record<string, unknown>): OpenApiDocument => ({
      paths: {
        '/waves/{id}/mute': {
          post: {
            operationId: 'muteWave',
            'x-6529-router': {
              enabled: true,
              auth: 'required',
              handler: {
                import: '@/api/waves/wave-writes.handlers',
                name: 'handleMuteWave'
              }
            },
            responses: {
              '200': { content: { 'application/json': { schema } } }
            }
          }
        }
      }
    });

    for (const schema of [
      { type: 'object' },
      { type: 'object', additionalProperties: true },
      {
        type: 'object',
        additionalProperties: false,
        properties: { muted: { type: 'boolean' } }
      },
      {
        type: 'object',
        additionalProperties: false,
        allOf: [{ $ref: '#/components/schemas/ApiWave' }]
      },
      {
        type: 'object',
        additionalProperties: false,
        patternProperties: { '^x-': { type: 'string' } }
      },
      { type: 'object', additionalProperties: false, not: { type: 'null' } }
    ]) {
      expect(() =>
        generateOpenApiRouteFiles(withDocumentedAuth(route(schema)))
      ).toThrow('inline empty object');
    }
  });

  it('aliases a model named like a generated operation type', () => {
    const operation = (operationId: string, bodySchema: string) => ({
      operationId,
      'x-6529-router': {
        enabled: true,
        auth: 'required' as const,
        handler: {
          import: '@/api/proxies/proxies.handlers',
          name: `handle${operationId}`
        }
      },
      requestBody: {
        content: {
          'application/json': {
            schema: { $ref: `#/components/schemas/${bodySchema}` }
          }
        }
      },
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ApiProfileProxyAction' }
            }
          }
        }
      }
    });
    const document: OpenApiDocument = {
      paths: {
        '/proxies/{proxyId}/actions/{actionId}/acceptance': {
          post: operation('acceptAction', 'AcceptActionRequest')
        },
        '/proxies/{proxyId}/actions/{actionId}': {
          put: operation('updateAction', 'ApiUpdateProxyActionRequest')
        }
      }
    };

    const operations = getFile(document, 'operations.ts');

    expect(operations).toContain(
      "import { AcceptActionRequest as AcceptActionRequestModel } from '@/api/generated/models/AcceptActionRequest';"
    );
    expect(operations).toContain(
      [
        'export type AcceptActionRequest = Request<',
        '  AcceptActionPathParams,',
        '  ApiResponse<AcceptActionResponse>,',
        '  AcceptActionRequestModel,'
      ].join('\n')
    );
    // Models with names of their own keep them.
    expect(operations).toContain(
      "import { ApiUpdateProxyActionRequest } from '@/api/generated/models/ApiUpdateProxyActionRequest';"
    );
    expect(operations).toContain(
      "import { ApiProfileProxyAction } from '@/api/generated/models/ApiProfileProxyAction';"
    );
    expect(operations).toContain(
      'export type AcceptActionResponse = ApiProfileProxyAction;'
    );
  });

  it('renames only whole model names inside a type expression', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z][A-Za-z]{0,10}$/), (operationId) => {
        const typePrefix =
          operationId.charAt(0).toUpperCase() + operationId.slice(1);
        const responseModel = `${typePrefix}Response`;
        const document: OpenApiDocument = {
          paths: {
            '/things': {
              get: {
                operationId,
                'x-6529-router': {
                  enabled: true,
                  handler: {
                    import: '@/api/things/things.handlers',
                    name: 'handleThings'
                  }
                },
                security: [],
                responses: {
                  '200': {
                    content: {
                      'application/json': {
                        schema: {
                          type: 'array',
                          items: {
                            $ref: `#/components/schemas/${responseModel}`
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        };
        const operations = getFile(document, 'operations.ts');
        expect(operations).toContain(
          `import { ${responseModel} as ${responseModel}Model } from '@/api/generated/models/${responseModel}';`
        );
        expect(operations).toContain(
          `export type ${responseModel} = ${responseModel}Model[];`
        );
      })
    );
  });

  it('fails when a clashing model has no free alias', () => {
    const body = (schemaName: string) => ({
      content: {
        'application/json': {
          schema: { $ref: `#/components/schemas/${schemaName}` }
        }
      }
    });
    const operation = (operationId: string, bodySchema: string) => ({
      operationId,
      'x-6529-router': {
        enabled: true,
        auth: 'required' as const,
        handler: {
          import: '@/api/proxies/proxies.handlers',
          name: `handle${operationId}`
        }
      },
      requestBody: body(bodySchema),
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ApiProfileProxyAction' }
            }
          }
        }
      }
    });
    const document: OpenApiDocument = {
      paths: {
        '/proxies/{proxyId}/actions/{actionId}/acceptance': {
          post: operation('acceptAction', 'AcceptActionRequest')
        },
        '/proxies/{proxyId}/actions/{actionId}/rejection': {
          post: operation('rejectAction', 'AcceptActionRequestModel')
        }
      }
    };

    expect(() =>
      generateOpenApiRouteFiles(withDocumentedAuth(document))
    ).toThrow('its alias AcceptActionRequestModel is taken too');
  });

  it('generates raw csv response route wiring', () => {
    const document: OpenApiDocument = {
      paths: {
        '/v2/drops/{id}/votes/download': {
          get: {
            operationId: 'downloadDropV2VotersById',
            'x-6529-router': {
              enabled: true,
              auth: 'optional',
              handler: {
                import: '@/api/drops/download-drop-v2-voters-by-id.handler',
                name: 'handleDownloadDropV2VotersById'
              }
            },
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                schema: { type: 'string' }
              }
            ],
            responses: {
              '200': {
                content: {
                  'text/csv': {
                    schema: {
                      type: 'string',
                      format: 'binary'
                    }
                  }
                }
              }
            }
          }
        }
      }
    };

    const routes = getFile(document, 'openapi-generated.routes.ts');
    const operations = getFile(document, 'operations.ts');

    expect(routes).toContain('res: Response<DownloadDropV2VotersByIdResponse>');
    expect(routes).toContain(
      [
        '    await runOpenApiRawOperation(req, res, () =>',
        '      handleDownloadDropV2VotersById(req, res)',
        '    );'
      ].join('\n')
    );
    expect(routes).not.toContain('Response<ApiResponse');
    expect(operations).toContain(
      'export type DownloadDropV2VotersByIdResponse = string;'
    );
    expect(operations).toContain(
      [
        'export type DownloadDropV2VotersByIdRequest = Request<',
        '  DownloadDropV2VotersByIdPathParams,',
        '  DownloadDropV2VotersByIdResponse,'
      ].join('\n')
    );
  });

  it('groups handler imports by module', () => {
    const response = {
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/ApiDropAndWave' }
        }
      }
    };
    const document: OpenApiDocument = {
      paths: {
        '/v2/drops': {
          get: {
            operationId: 'getDropsV2',
            'x-6529-router': {
              enabled: true,
              auth: 'optional',
              handler: {
                import: '@/api/drops/drops-v2.handlers',
                name: 'handleGetDropsV2'
              }
            },
            responses: { '200': response }
          }
        },
        '/v2/drops/{id}': {
          get: {
            operationId: 'getDropV2ById',
            'x-6529-router': {
              enabled: true,
              auth: 'optional',
              handler: {
                import: '@/api/drops/drops-v2.handlers',
                name: 'handleGetDropV2ById'
              }
            },
            responses: { '200': response }
          }
        }
      }
    };

    const routes = getFile(document, 'openapi-generated.routes.ts');

    expect(routes).toContain(
      "import { handleGetDropsV2, handleGetDropV2ById } from '@/api/drops/drops-v2.handlers';"
    );
    expect(routes.match(/@\/api\/drops\/drops-v2\.handlers/g)).toHaveLength(1);
  });

  it('generates optional cache middleware', () => {
    const document: OpenApiDocument = {
      paths: {
        '/v2/drops': {
          get: {
            operationId: 'getDropsV2',
            'x-6529-router': {
              enabled: true,
              auth: 'optional',
              cache: {
                ttlSeconds: 900,
                authDependent: true
              },
              handler: {
                import: '@/api/drops/get-drops-v2.handler',
                name: 'handleGetDropsV2'
              }
            },
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: {
                      $ref: '#/components/schemas/ApiDropV2PageWithoutCount'
                    }
                  }
                }
              }
            }
          }
        }
      }
    };

    const routes = getFile(document, 'openapi-generated.routes.ts');

    expect(routes).toContain(
      "import { cacheRequest } from '@/api/request-cache';"
    );
    expect(routes).toContain("import { Time } from '@/time';");
    expect(routes).toContain(
      [
        "router.get(\n  '/v2/drops',",
        "  openApiOperation('getDropsV2'),",
        '  maybeAuthenticatedUser(),',
        '  cacheRequest({ ttl: Time.seconds(900), authDependent: true }),',
        '  async ('
      ].join('\n')
    );
  });

  it('fails when an opted-in operation has no handler metadata', () => {
    const document: OpenApiDocument = {
      paths: {
        '/v2/drops': {
          get: {
            operationId: 'getDropsV2',
            'x-6529-router': { enabled: true },
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: {
                      $ref: '#/components/schemas/ApiDropV2PageWithoutCount'
                    }
                  }
                }
              }
            }
          }
        }
      }
    };

    expect(() => generateOpenApiRouteFiles(document)).toThrow(
      'missing handler import/name'
    );
  });

  it('fails when two opted-in operations resolve to the same express route', () => {
    const response = {
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/ApiDropAndWave' }
        }
      }
    };
    const document: OpenApiDocument = {
      paths: {
        '/v2/drops/{id}': {
          get: {
            operationId: 'getDropById',
            'x-6529-router': {
              enabled: true,
              handler: {
                import: '@/api/drops/get-drop.handler',
                name: 'getDropHandler'
              }
            },
            responses: { '200': response }
          }
        },
        '/v2/drops/:id': {
          get: {
            operationId: 'getDropByColonId',
            'x-6529-router': {
              enabled: true,
              handler: {
                import: '@/api/drops/get-drop-by-colon-id.handler',
                name: 'getDropByColonIdHandler'
              }
            },
            responses: { '200': response }
          }
        }
      }
    };

    expect(() => generateOpenApiRouteFiles(document)).toThrow(
      'Duplicate generated route GET /v2/drops/:id'
    );
  });
});

describe('auth consistency', () => {
  function documentWith(
    operations: {
      path: string;
      auth: 'required' | 'optional' | 'none';
      security?: Record<string, string[]>[];
    }[],
    globalSecurity?: Record<string, string[]>[]
  ): OpenApiDocument {
    return {
      security: globalSecurity,
      paths: Object.fromEntries(
        operations.map(({ path, auth, security }, index) => [
          path,
          {
            get: {
              operationId: `operation${index}`,
              security,
              'x-6529-router': {
                enabled: true,
                auth,
                handler: { import: '@/api/handlers', name: `handle${index}` }
              },
              responses: {
                '200': {
                  content: {
                    'application/json': {
                      schema: { $ref: '#/components/schemas/ApiThing' }
                    }
                  }
                }
              }
            }
          }
        ])
      )
    };
  }

  it('maps security to the router auth it documents', () => {
    expect(routerAuthOfSecurity([{ bearerAuth: [] }])).toBe('required');
    expect(routerAuthOfSecurity([{ bearerAuth: [] }, {}])).toBe('optional');
    expect(routerAuthOfSecurity([{}, { bearerAuth: [] }])).toBe('optional');
    expect(routerAuthOfSecurity([])).toBe('none');
    expect(routerAuthOfSecurity([{}])).toBe('none');
    // Handlers check other schemes themselves; the router does not.
    expect(routerAuthOfSecurity([{ cmsAgentGrant: [] }])).toBe('none');
    expect(
      routerAuthOfSecurity([{ bearerAuth: [] }, { cmsAgentGrant: [] }])
    ).toBeNull();
    expect(
      routerAuthOfSecurity([{ bearerAuth: [] }, {}, { cmsAgentGrant: [] }])
    ).toBeNull();
  });

  it('does not depend on the order of the alternatives', () => {
    const alternative = fc.constantFrom<Record<string, string[]>>(
      { bearerAuth: [] },
      {},
      { cmsAgentGrant: [] },
      { bearerAuth: [], cmsAgentGrant: [] }
    );
    fc.assert(
      fc.property(fc.array(alternative, { maxLength: 5 }), (security) => {
        expect(routerAuthOfSecurity([...security].reverse())).toBe(
          routerAuthOfSecurity(security)
        );
      })
    );
  });

  it('uses the global security when an operation has none of its own', () => {
    const document = documentWith(
      [
        { path: '/inherits', auth: 'required' },
        { path: '/public', auth: 'none', security: [] }
      ],
      [{ bearerAuth: [] }]
    );
    expect(() => generateOpenApiRouteFiles(document)).not.toThrow();
  });

  it('lists every operation whose security disagrees with its auth', () => {
    const document = documentWith(
      [
        { path: '/optional-inherits', auth: 'optional' },
        {
          path: '/required-allows-anonymous',
          auth: 'required',
          security: [{ bearerAuth: [] }, {}]
        },
        { path: '/none-inherits', auth: 'none' },
        {
          path: '/optional-or-grant',
          auth: 'optional',
          security: [{ bearerAuth: [] }, { cmsAgentGrant: [] }]
        },
        { path: '/fine', auth: 'optional', security: [{ bearerAuth: [] }, {}] }
      ],
      [{ bearerAuth: [] }]
    );
    expect(() => generateOpenApiRouteFiles(document)).toThrow(
      [
        'x-6529-router.auth and security disagree for 4 operation(s).',
        'The router enforces auth; security documents it. Make security match:',
        '  required: [{ bearerAuth: [] }] (or the global security)',
        '  optional: [{ bearerAuth: [] }, {}]',
        '  none: no bearerAuth requirement, for example security: []',
        '- GET /optional-inherits (operation0): x-6529-router.auth is optional, security says required',
        '- GET /required-allows-anonymous (operation1): x-6529-router.auth is required, security says optional',
        '- GET /none-inherits (operation2): x-6529-router.auth is none, security says required',
        '- GET /optional-or-grant (operation3): x-6529-router.auth is optional, security [{"bearerAuth":[]},{"cmsAgentGrant":[]}] is none of them'
      ].join('\n')
    );
  });

  it('passes for openapi.yaml', () => {
    const document = yaml.load(
      readFileSync(path.join(__dirname, 'openapi.yaml'), 'utf8')
    ) as OpenApiDocument;
    expect(() => generateOpenApiRouteFiles(document)).not.toThrow();
  });

  it('ignores operations that are not generated', () => {
    const document = documentWith(
      [{ path: '/x', auth: 'optional' }],
      [{ bearerAuth: [] }]
    );
    document.paths!['/x']!.get!['x-6529-router']!.enabled = false;
    expect(() => generateOpenApiRouteFiles(document)).not.toThrow();
  });
});
