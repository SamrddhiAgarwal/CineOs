/**
 * Local media storage layout (everything lives under MEDIA_ROOT, default <repo>/media):
 *
 *   projects/<projectId>/renders/<renderId>.mp4   finished films and trailers   (served at /media/…)
 *   projects/<projectId>/visuals/scene-<n>-<hash>.png  generated scene cards   (served at /media/…)
 *   library/<projectId>/scene-<n>.(png|jpg|jpeg|webp)  optional user-supplied scene images
 *   library/<projectId>/soundtrack.(mp3|m4a|aac|wav|ogg|flac)  optional user-supplied soundtrack
 *   tmp/<renderId>-<attempt>-<rand>/               per-attempt scratch space, always removed
 *
 * tmp/ is inside MEDIA_ROOT so finished files can be moved into place with an atomic rename.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config/env.js";

export const MEDIA_ROOT = config.media.root;
export const PUBLIC_DIR = path.join(MEDIA_ROOT, "projects");
export const LIBRARY_DIR = path.join(MEDIA_ROOT, "library");
export const TMP_DIR = path.join(MEDIA_ROOT, "tmp");

/** URL prefix under which PUBLIC_DIR is served by the API. */
export const MEDIA_URL_PREFIX = "/media";

export const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp"];
export const AUDIO_EXTENSIONS = [".mp3", ".m4a", ".aac", ".wav", ".ogg", ".flac"];

export function rendersDir(projectId: string): string {
  return path.join(PUBLIC_DIR, projectId, "renders");
}

export function visualsDir(projectId: string): string {
  return path.join(PUBLIC_DIR, projectId, "visuals");
}

export function projectLibraryDir(projectId: string): string {
  return path.join(LIBRARY_DIR, projectId);
}

/** Absolute path → path relative to MEDIA_ROOT (what MongoDB stores). */
export function toRelative(absPath: string): string {
  return path.relative(MEDIA_ROOT, absPath).split(path.sep).join("/");
}

/** Path relative to MEDIA_ROOT → absolute path, refusing anything that escapes MEDIA_ROOT. */
export function toAbsolute(relPath: string): string {
  const abs = path.resolve(MEDIA_ROOT, relPath);
  if (abs !== MEDIA_ROOT && !abs.startsWith(MEDIA_ROOT + path.sep)) {
    throw new Error(`Media path escapes MEDIA_ROOT: ${relPath}`);
  }
  return abs;
}

/** Public URL for a file under PUBLIC_DIR. */
export function publicUrl(absPath: string): string {
  const rel = path.relative(PUBLIC_DIR, absPath).split(path.sep).join("/");
  if (rel.startsWith("..")) throw new Error(`Not a public media file: ${absPath}`);
  return `${MEDIA_URL_PREFIX}/${rel}`;
}

export async function fileExists(absPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(absPath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** First existing file `<dir>/<base><ext>` for the given extensions (case-insensitive base match). */
export async function findLibraryFile(dir: string, base: string, extensions: string[]): Promise<string | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return null;
  }
  for (const ext of extensions) {
    const hit = entries.find((name) => name.toLowerCase() === `${base}${ext}`);
    if (hit && (await fileExists(path.join(dir, hit)))) return path.join(dir, hit);
  }
  return null;
}

export async function ensureMediaDirs(): Promise<void> {
  await Promise.all([PUBLIC_DIR, LIBRARY_DIR, TMP_DIR].map((d) => fs.mkdir(d, { recursive: true })));
}

/** Remove scratch directories left behind by crashed workers (older than maxAgeMs). */
export async function cleanStaleTmp(maxAgeMs: number): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await fs.readdir(TMP_DIR);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of entries) {
    const dir = path.join(TMP_DIR, name);
    try {
      const stat = await fs.stat(dir);
      if (stat.mtimeMs < cutoff) {
        await fs.rm(dir, { recursive: true, force: true });
        removed++;
      }
    } catch {
      /* already gone */
    }
  }
  return removed;
}
