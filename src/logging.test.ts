import { Logger } from '@/logging';

type ConsoleWithStdout = Console & { _stdout?: { write(text: string): void } };

async function captureLogOutput(write: () => void): Promise<string> {
  const lines: string[] = [];
  const target = console as ConsoleWithStdout;
  const stdout = Object.getOwnPropertyDescriptor(target, '_stdout');
  Object.defineProperty(target, '_stdout', {
    configurable: true,
    writable: true,
    value: { write: (text: string) => lines.push(text) }
  });
  const log = jest
    .spyOn(console, 'log')
    .mockImplementation((text: unknown) => lines.push(String(text)));
  try {
    write();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    log.mockRestore();
    if (stdout) Object.defineProperty(target, '_stdout', stdout);
    else delete target._stdout;
  }
  return lines.join('');
}

describe('Logger', () => {
  it('redacts provider credentials from messages, extra values and stacks', async () => {
    const secret = 'PlantedLoggerKey0123456789abcdef';
    const url = `https://eth-mainnet.g.alchemy.com/v2/${secret}`;
    const error = Object.assign(new Error(`server response 401 (${url})`), {
      info: { requestUrl: url }
    });
    const output = await captureLogOutput(() => {
      const logger = Logger.get('PROVIDER_SECRET_REDACTION_TEST');
      logger.warn(`[TRACE_BLOCK_FAILED] [ERROR=${error.message}]`, error);
      logger.error(error);
    });
    expect(output).toContain('[TRACE_BLOCK_FAILED]');
    expect(output).toContain('https://eth-mainnet.g.alchemy.com/v2/[redacted]');
    expect(output).not.toContain(secret);
  });
});
