import { AsyncLocalStorage } from 'node:async_hooks';
export function previewDomain() {
  const preview = activePreview();
  return preview ? new URL(preview.origin).host : undefined;
}
export type Preview = Readonly<{
  origin: string;
  web: string;
  handle: string;
  epochId: string;
  untilMs: number;
  waveUuid: string | null;
}>;
const context = new AsyncLocalStorage<Preview>();
export function activePreview() {
  const s = context.getStore();
  return s && Date.now() < s.untilMs ? s : null;
}
export function withinPreview(s: Preview, run: () => void) {
  context.run(s, run);
}
export function previewOrigins() {
  const preview = activePreview();
  return preview ? [preview.origin] : [];
}
