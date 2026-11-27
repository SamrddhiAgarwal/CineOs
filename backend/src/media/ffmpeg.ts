/**
 * Safe FFmpeg / FFprobe execution.
 *
 * Every call uses spawn() with an argument array and shell: false, so scene text, titles and
 * file names can never be interpreted by a shell. Text that ends up in filter graphs is passed
 * through `textfile=` files instead of being inlined (see renderPipeline.ts).
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { config } from "../config/env.js";

export const FFMPEG_INSTALL_HINT = "Install it with: sudo apt-get install -y ffmpeg (Debian/Ubuntu) or brew install ffmpeg (macOS).";

export class MediaToolMissingError extends Error {
  constructor(tool: string, binary: string) {
    super(`${tool} binary "${binary}" was not found. ${FFMPEG_INSTALL_HINT}`);
    this.name = "MediaToolMissingError";
  }
}

export class FfmpegError extends Error {
  constructor(message: string, public readonly stderrTail: string) {
    super(stderrTail ? `${message}: ${stderrTail}` : message);
    this.name = "FfmpegError";
  }
}

interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Expected output duration; enables fractional progress from `-progress pipe:1`. */
  expectedDurationSec?: number;
  onProgress?: (fraction: number) => void;
}

interface RunResult {
  stdout: string;
  stderr: string;
}

const STDERR_TAIL_CHARS = 1500;

function run(binary: string, tool: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: opts.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : null;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      if (opts.onProgress && opts.expectedDurationSec) {
        // -progress pipe:1 emits key=value lines; out_time_us is the encoded position.
        for (const match of chunk.matchAll(/out_time_us=(\d+)/g)) {
          const seconds = Number(match[1]) / 1e6;
          opts.onProgress(Math.min(1, seconds / opts.expectedDurationSec));
        }
      } else {
        stdout += chunk;
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-8000);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (timer) clearTimeout(timer);
      reject(err.code === "ENOENT" ? new MediaToolMissingError(tool, binary) : err);
    });

    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      const tail = stderr.trim().slice(-STDERR_TAIL_CHARS);
      if (timedOut) return reject(new FfmpegError(`${tool} timed out after ${opts.timeoutMs} ms`, tail));
      if (code !== 0) {
        return reject(new FfmpegError(`${tool} exited with ${signal ? `signal ${signal}` : `code ${code}`}`, tail));
      }
      resolve({ stdout, stderr });
    });
  });
}

/** Run ffmpeg with an argument array. `-hide_banner -nostdin -y` are always prepended. */
export function runFfmpeg(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const progressArgs = opts.onProgress ? ["-nostats", "-progress", "pipe:1"] : [];
  return run(config.media.ffmpegPath, "FFmpeg", ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", ...progressArgs, ...args], {
    timeoutMs: config.media.renderTimeoutMs,
    ...opts,
  });
}

export interface ProbeStream {
  index: number;
  codec_type: "video" | "audio" | "subtitle" | "data" | string;
  codec_name?: string;
  profile?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  duration?: string;
  sample_rate?: string;
  channels?: number;
  bit_rate?: string;
}

export interface ProbeResult {
  streams: ProbeStream[];
  format: { format_name?: string; duration?: string; size?: string; bit_rate?: string };
}

/** Inspect a media file with ffprobe. Throws FfmpegError for unreadable/invalid media. */
export async function probeMedia(file: string): Promise<ProbeResult> {
  await fs.access(file).catch(() => {
    throw new FfmpegError(`Media file not found: ${file}`, "");
  });
  const { stdout } = await run(
    config.media.ffprobePath,
    "FFprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file],
    { timeoutMs: 30_000 },
  );
  const parsed = JSON.parse(stdout) as Partial<ProbeResult>;
  return { streams: parsed.streams ?? [], format: parsed.format ?? {} };
}

export interface MediaToolStatus {
  available: boolean;
  ffmpegVersion: string | null;
  ffprobeVersion: string | null;
  error: string | null;
}

/** Check that both binaries exist and report their versions. Never throws. */
export async function checkMediaTools(): Promise<MediaToolStatus> {
  const firstLine = (s: string) => s.split("\n")[0]?.trim() ?? "";
  try {
    const ff = await run(config.media.ffmpegPath, "FFmpeg", ["-hide_banner", "-version"], { timeoutMs: 10_000 });
    const fp = await run(config.media.ffprobePath, "FFprobe", ["-hide_banner", "-version"], { timeoutMs: 10_000 });
    return { available: true, ffmpegVersion: firstLine(ff.stdout), ffprobeVersion: firstLine(fp.stdout), error: null };
  } catch (err) {
    return { available: false, ffmpegVersion: null, ffprobeVersion: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * True when the MP4 `moov` atom precedes `mdat` (i.e. `-movflags +faststart` took effect),
 * which lets browsers start playback before the whole file has downloaded.
 */
export async function isFastStart(file: string): Promise<boolean> {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    const header = Buffer.alloc(8);
    let offset = 0;
    while (offset + 8 <= size) {
      await handle.read(header, 0, 8, offset);
      let atomSize = header.readUInt32BE(0);
      const type = header.toString("latin1", 4, 8);
      if (type === "moov") return true;
      if (type === "mdat") return false;
      if (atomSize === 1) {
        const big = Buffer.alloc(8);
        await handle.read(big, 0, 8, offset + 8);
        atomSize = Number(big.readBigUInt64BE(0));
      }
      if (atomSize < 8) return false;
      offset += atomSize;
    }
    return false;
  } finally {
    await handle.close();
  }
}
