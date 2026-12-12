import {
  currentE2eePqCutoffMs,
  E2eePqConfigError,
  isE2eePqEnrolmentEnabled,
  readE2eePqCutoff,
  resetE2eePqConfigReports
} from '@/e2ee/e2ee-pq-policy';

const cutoff = (value: string) => readE2eePqCutoff({ E2EE_PQ_CUTOFF: value });

function captureMetrics(run: () => void): Record<string, unknown>[] {
  const write = jest
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);
  try {
    run();
    return write.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('PqConfigInvalid'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } finally {
    write.mockRestore();
  }
}

describe('E2EE post-quantum settings (D258(b))', () => {
  beforeEach(() => resetE2eePqConfigReports());

  describe('E2EE_PQ_FIRST_REQUESTS_ENABLED', () => {
    it('requires the exact runtime value true in every environment', () => {
      for (const value of [
        undefined,
        '',
        'false',
        'on',
        '1',
        'TRUE',
        ' true '
      ]) {
        expect(
          isE2eePqEnrolmentEnabled({
            NODE_ENV: 'local',
            E2EE_PQ_FIRST_REQUESTS_ENABLED: value
          })
        ).toBe(false);
      }
      expect(
        isE2eePqEnrolmentEnabled({ E2EE_PQ_FIRST_REQUESTS_ENABLED: 'true' })
      ).toBe(true);
    });

    it('fails closed if the runtime setting is unreadable', () => {
      expect(
        isE2eePqEnrolmentEnabled({
          get E2EE_PQ_FIRST_REQUESTS_ENABLED(): string {
            throw new Error('unavailable');
          }
        })
      ).toBe(false);
    });
  });

  describe('E2EE_PQ_CUTOFF', () => {
    it('is unset when missing or blank', () => {
      expect(readE2eePqCutoff({})).toBeNull();
      expect(cutoff('  ')).toBeNull();
    });

    it('reads an ISO 8601 instant with a zone or unix milliseconds', () => {
      expect(cutoff('2026-12-20T00:00:00Z')).toBe(Date.UTC(2026, 11, 20));
      expect(cutoff('2026-12-20T02:00:00+02:00')).toBe(Date.UTC(2026, 11, 20));
      expect(cutoff(' 2026-12-20T00:00:00.500Z ')).toBe(
        Date.UTC(2026, 11, 20) + 500
      );
      expect(cutoff(String(Date.UTC(2026, 11, 20)))).toBe(
        Date.UTC(2026, 11, 20)
      );
    });

    it.each([
      ['unix seconds', String(Math.floor(Date.UTC(2026, 11, 20) / 1000))],
      ['a date without a time', '2026-12-20'],
      ['an instant without a zone', '2026-12-20T00:00:00'],
      ['a day that does not exist', '2026-12-32T00:00:00Z'],
      ['February 30', '2027-02-30T00:00:00Z'],
      ['a time before the D258 decision', '2026-12-06T23:59:59Z'],
      ['the year 2100', '2100-01-01T00:00:00Z'],
      ['words', 'next week']
    ])('refuses %s', (_name, value) => {
      expect(() => cutoff(value)).toThrow(E2eePqConfigError);
    });

    it('fails safe on a malformed value: reported once, treated as unset', () => {
      const env = { E2EE_PQ_CUTOFF: '1797000000' };
      let results: (number | null)[] = [];
      const metrics = captureMetrics(() => {
        results = [currentE2eePqCutoffMs(env), currentE2eePqCutoffMs(env)];
      });
      expect(results).toEqual([null, null]);
      expect(metrics).toHaveLength(1);
      expect(metrics[0]).toMatchObject({
        PqConfigInvalid: 1,
        Setting: 'E2EE_PQ_CUTOFF',
        _aws: {
          CloudWatchMetrics: [
            expect.objectContaining({ Namespace: '6529/E2EE' })
          ]
        }
      });
    });

    it('applies a well-formed value', () => {
      expect(
        currentE2eePqCutoffMs({ E2EE_PQ_CUTOFF: '2027-01-15T12:00:00Z' })
      ).toBe(Date.UTC(2027, 0, 15, 12));
    });
  });

  it.each(['true', 'TRUE', '1', 'on', '', ' false '])(
    'does not open either path when the retired switch is %p',
    (legacy) => {
      expect(
        isE2eePqEnrolmentEnabled({ E2EE_PQ_ENROLMENT_ENABLED: legacy })
      ).toBe(false);
      expect(
        isE2eePqEnrolmentEnabled({
          E2EE_PQ_FIRST_REQUESTS_ENABLED: 'true',
          E2EE_PQ_ENROLMENT_ENABLED: legacy
        })
      ).toBe(false);
    }
  );
  it('allows only reviewed requests with the retired switch explicitly off', () => {
    expect(
      isE2eePqEnrolmentEnabled({
        E2EE_PQ_FIRST_REQUESTS_ENABLED: 'true',
        E2EE_PQ_ENROLMENT_ENABLED: 'false'
      })
    ).toBe(true);
  });
});
