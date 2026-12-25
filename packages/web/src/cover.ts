// The picture behind a server's page, and the matte colours it can fade into.
import type { CSSProperties } from 'react';
import type { ServerInfo } from '@srvmc/shared';
import { api } from './api.ts';

const MAX_W = 1920;

function hsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

function hex(h: number, s: number, l: number): string {
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const v = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(v * 255).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/** Dark enough to carry the panel's text, with only as much colour as a matte surface has. */
const matte = (h: number, s: number) => hex(h, Math.min(0.42, Math.max(0.2, s * 0.9)), 0.13);

/** Matte colours from a picture, the one its lower edge blends into first. */
export function matteColors(source: CanvasImageSource): string[] {
  const n = 48;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = n;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(source, 0, 0, n, n);
  const { data } = ctx.getImageData(0, 0, n, n);
  const hues = Array.from({ length: 12 }, () => ({ w: 0, x: 0, y: 0, s: 0 }));
  for (let i = 0; i < data.length; i += 4) {
    const [h, s, l] = hsl(data[i]!, data[i + 1]!, data[i + 2]!);
    const row = Math.floor(i / 4 / n) / n;
    // Grey, black and white say nothing about the hue; the lower half touches the fade.
    const w = s * (1 - Math.abs(2 * l - 1)) * (row > 0.5 ? 2 : 1);
    const b = hues[Math.floor(h / 30) % 12]!;
    b.w += w;
    b.x += Math.cos((h * Math.PI) / 180) * w;
    b.y += Math.sin((h * Math.PI) / 180) * w;
    b.s += s * w;
  }
  const total = hues.reduce((sum, b) => sum + b.w, 0);
  const colors = hues
    .filter((b) => b.w > total * 0.06 && b.w > 4)
    .sort((a, b) => b.w - a.w)
    .slice(0, 4)
    .map((b) => matte(((Math.atan2(b.y, b.x) * 180) / Math.PI + 360) % 360, b.s / b.w));
  return [...new Set([...colors, '#131217'])];
}

/** Any picture the browser can open, as a JPEG of a sensible size. */
export async function prepareCover(file: File): Promise<{ jpeg: Blob; colors: string[] }> {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, MAX_W / bmp.width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#131217';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const jpeg = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.86));
  if (!jpeg) throw new Error('JPEG');
  return { jpeg, colors: matteColors(canvas) };
}

export const coverUrl = (server: ServerInfo) => (server.cover ? api.coverUrl(server.id, server.cover.at) : null);

export function coverVars(server: ServerInfo | undefined): CSSProperties | undefined {
  if (!server?.cover) return undefined;
  return { ['--matte' as string]: server.cover.color, ['--cover' as string]: `url("${coverUrl(server)}")` };
}
