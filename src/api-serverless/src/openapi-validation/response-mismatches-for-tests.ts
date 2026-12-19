// For tests only. Route tests that run through the generated router with
// OPENAPI_REQUEST_VALIDATION=log and a response sample rate of 1 call
// `failOnResponseMismatches()` once at the top of the file: a test whose
// response does not match openapi.yaml then fails, unless it calls
// `allowResponseMismatches()` because it sends a wrong body on purpose.
//
// It counts the EMF lines the reporter writes for every mismatch, not the
// detailed log line, which is written once per 10 minutes per mismatch.

const EMF_TYPE = '"_type":"6529.openapi_contract_drift.v1"';

export interface ResponseMismatch {
  readonly operationId: string;
  readonly path: string;
  readonly keyword: string;
  readonly status: number;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parsed(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    // Not a whole EMF line (a prefix, or split across writes): not ours.
    return undefined;
  }
}

function responseMismatchOf(line: string): ResponseMismatch | undefined {
  if (!line.includes(EMF_TYPE)) return undefined;
  const fields = parsed(line);
  if (fields?.Outcome !== 'response_mismatch') return undefined;
  return {
    operationId: text(fields.OperationId),
    path: text(fields.Path),
    keyword: text(fields.Keyword),
    status: Number(fields.Status)
  };
}

export interface ResponseMismatchWatch {
  /** The mismatches the current test produced so far. */
  seen(): ResponseMismatch[];
  /** The current test sends a body that breaks the spec on purpose. */
  allowResponseMismatches(): void;
}

export function failOnResponseMismatches(): ResponseMismatchWatch {
  let seen: ResponseMismatch[] = [];
  let allowed = false;
  let write: jest.SpyInstance | undefined;

  beforeEach(() => {
    seen = [];
    allowed = false;
    const original = process.stdout.write.bind(process.stdout);
    write = jest.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: unknown,
      ...rest: unknown[]
    ) => {
      if (typeof chunk === 'string') {
        for (const line of chunk.split('\n')) {
          const mismatch = responseMismatchOf(line);
          if (mismatch) seen.push(mismatch);
        }
      }
      return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
  });

  // No wait here: the reporter runs in the response's `finish` listener,
  // before the client has read the body, and an extra tick lets a pooled
  // connection from a test that left a body unread reset the next request.
  afterEach(() => {
    write?.mockRestore();
    write = undefined;
    if (!allowed && seen.length) {
      throw new Error(
        `The response does not match openapi.yaml: ${JSON.stringify(seen)}. Fix the handler or the spec, or call allowResponseMismatches() in a test that sends a wrong body on purpose.`
      );
    }
  });

  return {
    seen: () => [...seen],
    allowResponseMismatches: () => {
      allowed = true;
    }
  };
}
