// Makes the screenshot a model sees smaller; an image costs tokens by its pixels, not its bytes.
// A 2x display gives 3508x2056 screenshots, several times the tokens of a page snapshot. The full
// image stays in the preview file. Uses macOS's own `sips`; elsewhere the image is left alone.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IMAGE_MAX = 1400;
const SIPS = '/usr/bin/sips';

// OCEAN_BROWSER_IMAGE_MAX: longest side in pixels (see fitSize); 0 keeps the full size.
export function imageMax(env = process.env) {
  const raw = (env.OCEAN_BROWSER_IMAGE_MAX ?? '').trim();
  const max = Number(raw);
  return raw && Number.isFinite(max) && max >= 0 ? max : IMAGE_MAX;
}

// `widthOnly` is for a full-page or element shot: limiting a long one by its height would make its
// text unreadable.
export function fitSize(width, height, max, widthOnly = false) {
  const side = widthOnly ? width : Math.max(width, height);
  if (!max || side <= max) return undefined;
  const scale = max / side;
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

const sips = (args) => {
  const run = spawnSync(SIPS, args, { encoding: 'utf8', timeout: 5_000 });
  if (run.status !== 0) throw new Error(run.stderr || 'sips failed');
  return run.stdout;
};

// Returns { item, from, to }, or undefined when the image already fits or cannot be read.
export function shrinkImage(item, max = IMAGE_MAX, { platform = process.platform, widthOnly = false } = {}) {
  if (!max || platform !== 'darwin' || !item?.data) return undefined;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ocean-shot-')); // mkdtemp makes it owner-only
  try {
    const source = path.join(dir, 'in');
    const target = path.join(dir, 'out.jpg');
    writeFileSync(source, Buffer.from(item.data, 'base64'), { mode: 0o600 });
    const found = sips(['-g', 'pixelWidth', '-g', 'pixelHeight', source]);
    const width = Number(found.match(/pixelWidth: (\d+)/)?.[1]);
    const height = Number(found.match(/pixelHeight: (\d+)/)?.[1]);
    const to = fitSize(width, height, max, widthOnly);
    if (!to) return undefined;
    sips(['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '--resampleHeightWidth', String(to.height), String(to.width), source, '--out', target]);
    return { item: { ...item, data: readFileSync(target).toString('base64'), mimeType: 'image/jpeg' }, from: { width, height }, to };
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
