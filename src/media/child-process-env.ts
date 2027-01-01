/**
 * The environment of a short-lived helper process (PNG previews, PDF
 * validation): the executable search path and native loader paths it may
 * need, without credentials or Node hooks such as NODE_OPTIONS.
 */
export function minimalChildProcessEnv(
  extra: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
    DYLD_LIBRARY_PATH: process.env.DYLD_LIBRARY_PATH,
    DYLD_FALLBACK_LIBRARY_PATH: process.env.DYLD_FALLBACK_LIBRARY_PATH,
    SystemRoot: process.env.SystemRoot,
    ...extra
  };
}
