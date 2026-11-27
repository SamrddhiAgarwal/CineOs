/**
 * FFmpeg render pipeline: screenplay scenes → MP4 (film animatic or trailer).
 *
 *   1. Resolve one still per scene: a valid user image from the media library, otherwise a
 *      generated scene card (PNG). Cards are content-addressed, so later renders reuse them.
 *   2. Render each segment as an H.264 clip: title cards from a lavfi colour source, scenes from
 *      their still with a slow push-in, scene tag, caption and fades.
 *   3. Join the clips with the concat demuxer (identical encoder settings → stream copy).
 *   4. Mux audio (none / FFmpeg-synthesised score / library soundtrack) with +faststart.
 *   5. Validate the result with ffprobe before moving it into permanent storage.
 *
 * All user/LLM text reaches FFmpeg through `textfile=` files read with `expansion=none`, and
 * FFmpeg runs with cwd = the scratch directory so filter graphs only reference bare file names.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AudioMode, MediaRenderAttrs, RenderAudio, RenderInput, RenderKind, RenderOutput } from "../models/MediaRender.js";
import { FfmpegError, isFastStart, probeMedia, runFfmpeg } from "./ffmpeg.js";
import {
  AUDIO_EXTENSIONS,
  IMAGE_EXTENSIONS,
  TMP_DIR,
  fileExists,
  findLibraryFile,
  projectLibraryDir,
  publicUrl,
  rendersDir,
  toAbsolute,
  toRelative,
  visualsDir,
} from "./storage.js";

// ── Output format ────────────────────────────────────────────────────────────

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 30;
/** Bump when the scene-card design changes so stale cached cards are not reused. */
const CARD_STYLE_VERSION = 2;

/** Identical settings for every segment, so the concat demuxer can stream-copy them. */
const VIDEO_ENCODE = [
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "22",
  "-profile:v", "high", "-level", "4.0", "-pix_fmt", "yuv420p",
  "-r", String(FPS), "-g", String(FPS * 2), "-video_track_timescale", "15360", "-an",
];

const ACCENTS = ["0xE0A040", "0x4FB3D9", "0xD9604F", "0x7FC77A", "0xB58BE0", "0xE0C04F"];

// ── Planning (pure; used by the API when a render is requested) ─────────────

/** Seconds of title/end cards around the scenes. */
export const FIXED_SECONDS: Record<RenderKind, number> = { film: 8, trailer: 11 };
export const DEFAULT_TARGET_SECONDS: Record<RenderKind, number> = { film: 45, trailer: 22 };
const SCENE_BOUNDS: Record<RenderKind, [number, number]> = { film: [4, 15], trailer: [2.5, 4] };
export const MAX_TRAILER_SCENES = 6;

const roundHalf = (n: number) => Math.round(n * 2) / 2;

/** Scene durations proportional to the screenplay's estimates, scaled to fit the target length. */
export function computeSceneDurations(kind: RenderKind, estimatesMinutes: number[], targetSeconds: number): number[] {
  const [min, max] = SCENE_BOUNDS[kind];
  const available = Math.max(targetSeconds - FIXED_SECONDS[kind], min * estimatesMinutes.length);
  const weights = estimatesMinutes.map((m) => (m > 0 ? m : 1));
  const total = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => Math.min(max, Math.max(min, roundHalf((available * w) / total))));
}

interface CaptionSource {
  action: string;
  summary: string;
  dialogue: { character: string; line: string }[];
}

function firstSentence(text: string): string {
  const clean = cleanText(text);
  const match = clean.match(/^(.+?[.!?])(\s|$)/);
  return match?.[1] ?? clean;
}

/**
 * Film: first line of dialogue (or the opening action).
 * Trailer: the punchiest short line not already used by an earlier cut, quoted.
 */
export function pickCaption(kind: RenderKind, scene: CaptionSource, used: Set<string> = new Set()): string {
  const lines = scene.dialogue.filter((d) => cleanText(d.line).length > 0);
  if (kind === "trailer") {
    const fresh = lines.filter((d) => !used.has(`“${cleanText(d.line)}”`));
    const short = [...fresh].sort((a, b) => a.line.length - b.line.length).find((d) => d.line.length <= 80) ?? fresh[0];
    const caption = short ? `“${cleanText(short.line)}”` : firstSentence(scene.summary);
    used.add(caption);
    return caption;
  }
  const first = lines[0];
  return first ? `${cleanText(first.character).toUpperCase()}: ${cleanText(first.line)}` : firstSentence(scene.action || scene.summary);
}

// ── Text helpers ─────────────────────────────────────────────────────────────

export function cleanText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

/** Greedy word wrap; the last line gets an ellipsis when text is cut. */
export function wrapText(text: string, maxChars: number, maxLines: number): string[] {
  const words = cleanText(text).split(" ").filter(Boolean);
  const lines: string[] = [];
  let current = "";
  let truncated = false;
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    if (lines.length === maxLines) {
      truncated = true;
      current = "";
      break;
    }
    current = word.length > maxChars ? `${word.slice(0, maxChars - 1)}…` : word;
  }
  if (current && lines.length < maxLines) lines.push(current);
  else if (current) truncated = true;
  if (truncated && lines.length > 0) {
    const last = lines[lines.length - 1]!;
    lines[lines.length - 1] = `${last.slice(0, Math.max(0, maxChars - 1)).replace(/[\s,.;:]+$/, "")}…`;
  }
  return lines;
}

const FONT_REGULAR = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const SAFE_FILTER_PATH = /^[\w./-]+$/;

let fontCache: { regular: string; bold: string } | null = null;

/** drawtext font options: DejaVu files when present, otherwise fontconfig's default sans. */
async function fonts(): Promise<{ regular: string; bold: string }> {
  if (fontCache) return fontCache;
  const pick = async (file: string) => (SAFE_FILTER_PATH.test(file) && (await fileExists(file)) ? `fontfile=${file}` : "font=Sans");
  fontCache = { regular: await pick(FONT_REGULAR), bold: await pick(FONT_BOLD) };
  return fontCache;
}

interface TextBlock {
  lines: string[];
  /** drawtext x expression, e.g. "110" or "(w-text_w)/2". */
  x: string;
  y: number;
  size: number;
  color: string;
  lineHeight?: number;
  bold?: boolean;
  box?: boolean;
}

/**
 * One drawtext filter per line (FFmpeg 8's drawtext renders embedded newlines as a glyph).
 * Each line is written to `<prefix>-<i>.txt` in the scratch dir and read with expansion=none,
 * so quotes, colons, percent signs and backslashes in LLM text are drawn literally.
 */
async function drawTextFilters(workDir: string, prefix: string, block: TextBlock): Promise<string[]> {
  const f = await fonts();
  const filters: string[] = [];
  const lineHeight = block.lineHeight ?? Math.round(block.size * 1.35);
  for (const [i, line] of block.lines.entries()) {
    if (!line) continue;
    const file = `${prefix}-${i}.txt`;
    await fs.writeFile(path.join(workDir, file), line, "utf8");
    const box = block.box ? ":box=1:boxcolor=black@0.62:boxborderw=14" : "";
    filters.push(
      `drawtext=${block.bold ? f.bold : f.regular}:textfile=${file}:expansion=none:fontsize=${block.size}` +
        `:fontcolor=${block.color}${box}:x=${block.x}:y=${block.y + i * lineHeight}`,
    );
  }
  return filters;
}

// ── Scene visuals ────────────────────────────────────────────────────────────

interface ResolvedVisual {
  absPath: string;
  source: "library-image" | "scene-card";
  reused: boolean;
  note: string | null;
}

/** A user image at media/library/<projectId>/scene-<n>.<ext>, if present and decodable. */
async function libraryImage(projectId: string, sceneNumber: number): Promise<{ path: string | null; note: string | null }> {
  const file = await findLibraryFile(projectLibraryDir(projectId), `scene-${sceneNumber}`, IMAGE_EXTENSIONS);
  if (!file) return { path: null, note: null };
  try {
    const probe = await probeMedia(file);
    const video = probe.streams.find((s) => s.codec_type === "video");
    if (!video || !video.width || !video.height) throw new Error("no decodable image stream");
    return { path: file, note: null };
  } catch (err) {
    const reason = err instanceof FfmpegError ? err.message.split("\n")[0] : String(err);
    return { path: null, note: `Library image ${path.basename(file)} is not valid media (${reason}); generated a scene card instead.` };
  }
}

async function createSceneCard(workDir: string, projectId: string, input: RenderInput, accent: string): Promise<{ absPath: string; reused: boolean }> {
  const eyebrow = [`SCENE ${input.sceneNumber}`, `ACT ${input.act}`, cleanText(input.timeOfDay).toUpperCase()].filter(Boolean).join("  ·  ");
  const heading = wrapText(input.heading.toUpperCase(), 34, 2);
  const summary = wrapText(input.summary, 60, 4);
  const cast = input.characters.length ? wrapText(`WITH  ${input.characters.join("  ·  ").toUpperCase()}`, 66, 1) : [];

  const hash = createHash("sha256")
    .update(JSON.stringify({ v: CARD_STYLE_VERSION, eyebrow, heading, summary, cast, accent }))
    .digest("hex")
    .slice(0, 16);
  const dir = visualsDir(projectId);
  const absPath = path.join(dir, `scene-${input.sceneNumber}-${hash}.png`);
  if (await fileExists(absPath)) return { absPath, reused: true };

  // Layout keeps the bottom ~190 px (after the clip's push-in zoom) free for subtitles.
  const prefix = `card${input.sceneNumber}`;
  const left = "150";
  const headingY = 150;
  const summaryY = headingY + heading.length * 62 + 30;
  const castY = summaryY + summary.length * 38 + 22;
  const filters = [
    ...(await drawTextFilters(workDir, `${prefix}-num`, {
      lines: [String(input.sceneNumber).padStart(2, "0")], x: "w-text_w-170", y: 250, size: 240, color: "white@0.06", bold: true,
    })),
    `drawbox=x=150:y=78:w=84:h=6:color=${accent}:t=fill`,
    ...(await drawTextFilters(workDir, `${prefix}-eyebrow`, { lines: [eyebrow], x: left, y: 102, size: 24, color: accent, bold: true })),
    ...(await drawTextFilters(workDir, `${prefix}-heading`, { lines: heading, x: left, y: headingY, size: 48, color: "white", bold: true, lineHeight: 62 })),
    ...(await drawTextFilters(workDir, `${prefix}-summary`, { lines: summary, x: left, y: summaryY, size: 27, color: "0xC9CFDD", lineHeight: 38 })),
    ...(await drawTextFilters(workDir, `${prefix}-cast`, { lines: cast, x: left, y: castY, size: 21, color: "0x8A93A8", bold: true })),
    "vignette=PI/5",
  ];

  await fs.mkdir(dir, { recursive: true });
  const tmpPng = `${prefix}.png`;
  await runFfmpeg(["-f", "lavfi", "-i", `color=c=0x0D1220:s=${WIDTH}x${HEIGHT}:d=1`, "-vf", filters.join(","), "-frames:v", "1", tmpPng], { cwd: workDir });
  await fs.rename(path.join(workDir, tmpPng), absPath);
  return { absPath, reused: false };
}

async function resolveVisual(workDir: string, projectId: string, input: RenderInput, accent: string): Promise<ResolvedVisual> {
  const lib = await libraryImage(projectId, input.sceneNumber);
  if (lib.path) return { absPath: lib.path, source: "library-image", reused: true, note: null };
  const card = await createSceneCard(workDir, projectId, input, accent);
  return { absPath: card.absPath, source: "scene-card", reused: card.reused, note: lib.note };
}

// ── Segment rendering ────────────────────────────────────────────────────────

async function renderSceneClip(
  workDir: string,
  index: number,
  visualAbs: string,
  input: RenderInput,
  kind: RenderKind,
  onProgress: (f: number) => void,
): Promise<string> {
  const duration = input.durationSeconds;
  const frames = Math.round(duration * FPS);
  const fade = kind === "trailer" ? 0.25 : 0.5;
  const zoomStep = kind === "trailer" ? 0.0016 : 0.0006;
  const captionLines = wrapText(input.caption, 64, 2);
  const captionSize = 30;
  const captionTop = HEIGHT - 64 - captionLines.length * (captionSize + 28);

  const filters = [
    `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease`,
    `pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=black`,
    "setsar=1",
    `zoompan=z='min(1+${zoomStep}*on,1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${WIDTH}x${HEIGHT}:fps=${FPS}`,
    // Scene cards already show the scene number; user images get a small tag.
    ...(input.visualSource === "library-image"
      ? await drawTextFilters(workDir, `clip${index}-tag`, {
          lines: [`SCENE ${input.sceneNumber}  ·  ${cleanText(input.heading).toUpperCase().slice(0, 48)}`],
          x: "48", y: 40, size: 20, color: "white@0.9", bold: true, box: true,
        })
      : []),
    ...(await drawTextFilters(workDir, `clip${index}-caption`, {
      lines: captionLines, x: "(w-text_w)/2", y: captionTop, size: captionSize, color: "white", box: true, lineHeight: captionSize + 28,
    })),
    `fade=t=in:st=0:d=${fade}`,
    `fade=t=out:st=${(duration - fade).toFixed(2)}:d=${fade}`,
    "format=yuv420p",
  ];

  const out = `seg-${String(index).padStart(2, "0")}.mp4`;
  await runFfmpeg(["-i", visualAbs, "-vf", filters.join(","), "-frames:v", String(frames), ...VIDEO_ENCODE, out], {
    cwd: workDir,
    expectedDurationSec: duration,
    onProgress,
  });
  return out;
}

interface TitleCardSpec {
  duration: number;
  blocks: Omit<TextBlock, "x">[];
  background?: string;
}

async function renderTitleCard(workDir: string, index: number, spec: TitleCardSpec, onProgress: (f: number) => void): Promise<string> {
  const filters: string[] = [];
  for (const [b, block] of spec.blocks.entries()) {
    filters.push(...(await drawTextFilters(workDir, `title${index}-${b}`, { ...block, x: "(w-text_w)/2" })));
  }
  filters.push("fade=t=in:st=0:d=0.6", `fade=t=out:st=${(spec.duration - 0.6).toFixed(2)}:d=0.6`, "format=yuv420p");
  const out = `seg-${String(index).padStart(2, "0")}.mp4`;
  await runFfmpeg(
    [
      "-f", "lavfi", "-i", `color=c=${spec.background ?? "0x07090F"}:s=${WIDTH}x${HEIGHT}:r=${FPS}:d=${spec.duration}`,
      "-vf", filters.join(","), "-t", String(spec.duration), ...VIDEO_ENCODE, out,
    ],
    { cwd: workDir, expectedDurationSec: spec.duration, onProgress },
  );
  return out;
}

/** Vertically centre a stack of text blocks (sizes/line counts known up front). */
function centredBlocks(blocks: { lines: string[]; size: number; color: string; bold?: boolean; gapAfter?: number }[]): Omit<TextBlock, "x">[] {
  const heights = blocks.map((b) => b.lines.length * Math.round(b.size * 1.35) + (b.gapAfter ?? 0));
  let y = Math.round((HEIGHT - heights.reduce((a, c) => a + c, 0)) / 2);
  return blocks.map((b, i) => {
    const out = { lines: b.lines, size: b.size, color: b.color, bold: b.bold, y };
    y += heights[i]!;
    return out;
  });
}

type Segment = { type: "title"; spec: TitleCardSpec } | { type: "scene"; inputIndex: number };

function planSegments(render: Pick<MediaRenderAttrs, "kind" | "titles" | "inputs">): Segment[] {
  const { title, logline, genre } = render.titles;
  const titleLines = wrapText(title.toUpperCase(), 28, 2);
  const genreLabel = cleanText(genre).toUpperCase();

  if (render.kind === "film") {
    return [
      {
        type: "title",
        spec: {
          duration: 4,
          blocks: centredBlocks([
            { lines: titleLines, size: 64, color: "white", bold: true, gapAfter: 18 },
            { lines: wrapText(logline, 70, 2), size: 26, color: "0xC9CFDD", gapAfter: 26 },
            { lines: [`${genreLabel}  ·  A CINEOS PRODUCTION`], size: 20, color: "0xE0A040", bold: true },
          ]),
        },
      },
      ...render.inputs.map((_, i) => ({ type: "scene" as const, inputIndex: i })),
      {
        type: "title",
        spec: {
          duration: 4,
          blocks: centredBlocks([
            { lines: ["THE END"], size: 54, color: "white", bold: true, gapAfter: 20 },
            { lines: titleLines, size: 28, color: "0xC9CFDD", gapAfter: 22 },
            { lines: [`${render.inputs.length} SCENES  ·  ASSEMBLED WITH FFMPEG BY CINEOS`], size: 18, color: "0x8A93A8" },
          ]),
        },
      },
    ];
  }

  // Trailer: hook card, fast scene cuts with a mid-point logline card, title reveal, release card.
  const scenes = render.inputs.map((_, i) => ({ type: "scene" as const, inputIndex: i }));
  const mid = Math.ceil(scenes.length / 2);
  return [
    {
      type: "title",
      spec: { duration: 3, blocks: centredBlocks([{ lines: [`A ${genreLabel} FROM CINEOS`], size: 34, color: "0xE0A040", bold: true }]) },
    },
    ...scenes.slice(0, mid),
    {
      type: "title",
      spec: { duration: 2.5, blocks: centredBlocks([{ lines: wrapText(logline.toUpperCase(), 40, 3), size: 32, color: "white", bold: true }]) },
    },
    ...scenes.slice(mid),
    {
      type: "title",
      spec: { duration: 3, blocks: centredBlocks([{ lines: titleLines, size: 76, color: "white", bold: true }]) },
    },
    {
      type: "title",
      spec: { duration: 2.5, background: "0x000000", blocks: centredBlocks([{ lines: ["COMING SOON"], size: 40, color: "0xE0A040", bold: true }]) },
    },
  ];
}

// ── Audio ────────────────────────────────────────────────────────────────────

/** Long ambient drone for films, low pulsing hits for trailers — synthesised by FFmpeg's aevalsrc. */
function scoreExpression(kind: RenderKind): string {
  return kind === "film"
    ? "0.10*sin(2*PI*110*t)*(0.65+0.35*sin(2*PI*0.2*t))+0.06*sin(2*PI*164.81*t)+0.05*sin(2*PI*220*t)*(0.5+0.5*sin(2*PI*0.13*t))"
    : "0.22*sin(2*PI*55*t)*exp(-5*mod(t,0.8))+0.07*sin(2*PI*110*t)*(0.6+0.4*sin(2*PI*0.5*t))+0.04*sin(2*PI*220*t)";
}

export async function findLibrarySoundtrack(projectId: string): Promise<string | null> {
  return findLibraryFile(projectLibraryDir(projectId), "soundtrack", AUDIO_EXTENSIONS);
}

async function muxFinal(
  workDir: string,
  joined: string,
  totalSeconds: number,
  kind: RenderKind,
  projectId: string,
  mode: AudioMode,
  onProgress: (f: number) => void,
): Promise<{ file: string; audio: RenderAudio }> {
  const out = "final.mp4";
  const fadeOutStart = Math.max(0, totalSeconds - 2).toFixed(2);
  const audioFilter = `aformat=sample_rates=48000:channel_layouts=stereo,afade=t=in:st=0:d=1.5,afade=t=out:st=${fadeOutStart}:d=2`;
  const tail = ["-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "-t", totalSeconds.toFixed(3), out];
  const opts = { cwd: workDir, expectedDurationSec: totalSeconds, onProgress };

  if (mode === "none") {
    await runFfmpeg(["-i", joined, "-map", "0:v:0", "-c:v", "copy", "-an", "-movflags", "+faststart", out], opts);
    return { file: out, audio: { requested: "none", included: false, source: null, note: "No audio requested; the MP4 has no audio track." } };
  }

  if (mode === "score") {
    const source = `aevalsrc=exprs='${scoreExpression(kind)}':s=48000:d=${totalSeconds.toFixed(3)}`;
    await runFfmpeg(
      ["-i", joined, "-f", "lavfi", "-i", source, "-filter_complex", `[1:a]${audioFilter}[a]`, "-map", "0:v:0", "-map", "[a]", "-c:v", "copy", ...tail],
      opts,
    );
    return { file: out, audio: { requested: "score", included: true, source: "ffmpeg-aevalsrc", note: null } };
  }

  // library: the project's own soundtrack, looped/trimmed to the cut. Missing or invalid audio is an error.
  const soundtrack = await findLibrarySoundtrack(projectId);
  if (!soundtrack) {
    throw new FfmpegError(`Audio mode "library" requested but no soundtrack file exists in ${toRelative(projectLibraryDir(projectId))}/`, "");
  }
  const probe = await probeMedia(soundtrack);
  if (!probe.streams.some((s) => s.codec_type === "audio")) {
    throw new FfmpegError(`Soundtrack ${path.basename(soundtrack)} contains no audio stream`, "");
  }
  await runFfmpeg(
    [
      "-i", joined, "-stream_loop", "-1", "-i", soundtrack,
      "-filter_complex", `[1:a]atrim=0:${totalSeconds.toFixed(3)},asetpts=PTS-STARTPTS,${audioFilter}[a]`,
      "-map", "0:v:0", "-map", "[a]", "-c:v", "copy", ...tail,
    ],
    opts,
  );
  return { file: out, audio: { requested: "library", included: true, source: toRelative(soundtrack), note: null } };
}

// ── Validation ───────────────────────────────────────────────────────────────

async function validateOutput(absPath: string, expectedSeconds: number, expectAudio: boolean): Promise<Omit<RenderOutput, "path" | "url">> {
  const probe = await probeMedia(absPath);
  const video = probe.streams.find((s) => s.codec_type === "video");
  const audio = probe.streams.find((s) => s.codec_type === "audio");
  const duration = Number(probe.format.duration ?? video?.duration ?? 0);
  const problems: string[] = [];

  if (!video) problems.push("no video stream");
  if (video && video.codec_name !== "h264") problems.push(`video codec is ${video.codec_name}, expected h264`);
  if (video && video.pix_fmt !== "yuv420p") problems.push(`pixel format is ${video.pix_fmt}, expected yuv420p`);
  if (!(duration > 0)) problems.push("duration is zero");
  if (Math.abs(duration - expectedSeconds) > 0.5) problems.push(`duration ${duration.toFixed(2)}s differs from planned ${expectedSeconds.toFixed(2)}s`);
  if (expectAudio && !audio) problems.push("audio was requested but the output has no audio stream");
  if (expectAudio && audio && audio.codec_name !== "aac") problems.push(`audio codec is ${audio.codec_name}, expected aac`);
  if (!expectAudio && audio) problems.push("output has an unexpected audio stream");
  const fastStart = await isFastStart(absPath);
  if (!fastStart) problems.push("moov atom is not at the start of the file (faststart missing)");
  if (problems.length > 0) throw new FfmpegError(`Output validation failed: ${problems.join("; ")}`, "");

  const stat = await fs.stat(absPath);
  return {
    sizeBytes: stat.size,
    durationSeconds: Math.round(duration * 1000) / 1000,
    width: video!.width ?? 0,
    height: video!.height ?? 0,
    frameRate: video!.r_frame_rate ?? `${FPS}/1`,
    videoCodec: video!.codec_name ?? "h264",
    videoProfile: video!.profile ?? null,
    pixelFormat: video!.pix_fmt ?? "yuv420p",
    audioCodec: audio?.codec_name ?? null,
    hasAudio: Boolean(audio),
    fastStart,
  };
}

// ── Entry point ──────────────────────────────────────────────────────────────

export type RenderablePlan = Pick<MediaRenderAttrs, "kind" | "titles" | "inputs" | "audio"> & {
  renderId: string;
  projectId: string;
};

export interface PipelineResult {
  inputs: RenderInput[];
  audio: RenderAudio;
  output: RenderOutput;
}

/** stage label + overall fraction 0..1 */
export type ProgressReporter = (stage: string, fraction: number) => void;

export async function runRenderPipeline(plan: RenderablePlan, attempt: number, report: ProgressReporter): Promise<PipelineResult> {
  const workDir = path.join(TMP_DIR, `${plan.renderId}-a${attempt}-${randomUUID().slice(0, 8)}`);
  await fs.mkdir(workDir, { recursive: true });

  try {
    const inputs = plan.inputs.map((i) => ({ ...i }));
    const segments = planSegments({ kind: plan.kind, titles: plan.titles, inputs });
    const segmentSeconds = segments.map((s) => (s.type === "title" ? s.spec.duration : inputs[s.inputIndex]!.durationSeconds));
    const totalSeconds = segmentSeconds.reduce((a, b) => a + b, 0);

    // Progress budget: visuals 10%, segments 70% (by duration), concat 5%, mux 10%, validation 5%.
    report("preparing visuals", 0.02);
    for (const [i, input] of inputs.entries()) {
      const visual = await resolveVisual(workDir, plan.projectId, input, ACCENTS[(input.sceneNumber - 1) % ACCENTS.length]!);
      input.visualSource = visual.source;
      input.visualPath = toRelative(visual.absPath);
      input.visualReused = visual.reused;
      input.note = visual.note;
      report(`scene ${input.sceneNumber} visual ${visual.reused ? "reused" : "generated"}`, 0.02 + 0.08 * ((i + 1) / inputs.length));
    }

    const clipFiles: string[] = [];
    let doneSeconds = 0;
    for (const [index, segment] of segments.entries()) {
      const seconds = segmentSeconds[index]!;
      const base = doneSeconds;
      const stage = segment.type === "title" ? `rendering title card ${index + 1}/${segments.length}` : `rendering scene ${inputs[segment.inputIndex]!.sceneNumber} (${index + 1}/${segments.length})`;
      const onProgress = (f: number) => report(stage, 0.1 + 0.7 * ((base + f * seconds) / totalSeconds));
      onProgress(0);
      if (segment.type === "title") {
        clipFiles.push(await renderTitleCard(workDir, index, segment.spec, onProgress));
      } else {
        const input = inputs[segment.inputIndex]!;
        const visualAbs = toAbsolute(input.visualPath!);
        if (!(await fileExists(visualAbs))) throw new FfmpegError(`Scene visual disappeared before rendering: ${input.visualPath}`, "");
        clipFiles.push(await renderSceneClip(workDir, index, visualAbs, input, plan.kind, onProgress));
      }
      doneSeconds += seconds;
    }

    report("concatenating scenes", 0.8);
    await fs.writeFile(path.join(workDir, "concat.txt"), clipFiles.map((f) => `file '${f}'`).join("\n") + "\n", "utf8");
    await runFfmpeg(["-f", "concat", "-safe", "0", "-i", "concat.txt", "-c", "copy", "joined.mp4"], { cwd: workDir });

    report(plan.audio.requested === "none" ? "finalising video (no audio)" : `adding ${plan.audio.requested} audio`, 0.85);
    const mux = await muxFinal(workDir, "joined.mp4", totalSeconds, plan.kind, plan.projectId, plan.audio.requested, (f) =>
      report(plan.audio.requested === "none" ? "finalising video (no audio)" : `adding ${plan.audio.requested} audio`, 0.85 + 0.1 * f),
    );

    report("validating output with ffprobe", 0.95);
    const finalTmp = path.join(workDir, mux.file);
    const meta = await validateOutput(finalTmp, totalSeconds, mux.audio.included);

    const destDir = rendersDir(plan.projectId);
    await fs.mkdir(destDir, { recursive: true });
    const dest = path.join(destDir, `${plan.renderId}.mp4`);
    await fs.rename(finalTmp, dest);

    report("completed", 1);
    return { inputs, audio: mux.audio, output: { ...meta, path: toRelative(dest), url: publicUrl(dest) } };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}
