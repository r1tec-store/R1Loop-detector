/**
 * Shared engine types. Every numeric field in results is either measured from the
 * media (decoded pixels / PCM samples / container metadata) or explicitly labelled
 * as an estimate via `Provenance`.
 */

export type DetectionMode = 'video' | 'audio' | 'combined';
export type Provenance = 'measured' | 'estimated';
export type FpsSource = 'container' | 'playback-measured' | 'ffmpeg-probe' | 'assumed';

export interface AnalysisSettings {
  mode: DetectionMode;
  /** Max number of coarse video samples (memory/time budget). */
  maxVideoSamples: number;
  /** Analysis resolution (square, pixels) for captured frames. */
  analysisSize: number;
  /** Minimum loop duration to report (seconds). */
  minLoopSeconds: number;
  /** Maximum loop duration to report (seconds), 0 = unlimited. */
  maxLoopSeconds: number;
  /** 0..1 — higher accepts weaker matches (more candidates, more false positives). */
  sensitivity: number;
  /** Max candidates per stream kept after ranking. */
  maxCandidates: number;
}

export const DEFAULT_SETTINGS: AnalysisSettings = {
  mode: 'combined',
  maxVideoSamples: 1500,
  analysisSize: 128,
  minLoopSeconds: 1,
  maxLoopSeconds: 0,
  sensitivity: 0.5,
  maxCandidates: 8,
};

export interface MediaInfo {
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
  width?: number;
  height?: number;
  fps?: number;
  fpsSource?: FpsSource;
  frameCount?: number;
  /** Presentation time of the first frame (s). */
  startTime?: number;
  audioSampleRate?: number;
  container?: string;
  videoCodec?: string;
}

/** Decoded RGBA pixels at analysis resolution (size x size). */
export interface RgbaFrame {
  frameIndex: number;
  time: number;
  size: number;
  data: Uint8ClampedArray;
}

/** Source of decoded frames. Browser: <video> seeking. Tests: native ffmpeg. */
export interface FrameSource {
  readonly fps: number;
  readonly frameCount: number;
  readonly duration: number;
  readonly size: number;
  /** Returns frames for the given (native) frame indices, in the same order. */
  getFrames(frameIndices: number[], onProgress?: (done: number) => void): Promise<RgbaFrame[]>;
}

export interface AudioInput {
  sampleRate: number;
  /** Mono PCM in [-1, 1]. */
  samples: Float32Array;
}

export interface Bits64 {
  hi: number;
  lo: number;
}

export interface FrameFeatures {
  frameIndex: number;
  time: number;
  /** 32x32 luma, zero-mean & unit-norm (brightness/contrast normalized). */
  g32: Float32Array;
  /** 8x8 luma, zero-mean & unit-norm (multi-scale, tolerant to small offsets). */
  g8: Float32Array;
  phash: Bits64;
  dhash: Bits64;
  ahash: Bits64;
  /** HSV histogram 16x4x4, L1-normalized. */
  hsv: Float32Array;
  /** Sobel orientation histogram (8 bins, magnitude-weighted, L1-normalized). */
  edges: Float32Array;
  edgeDensity: number;
  brightness: number;
  contrast: number;
  meanRgb: [number, number, number];
  /** 64x64 luma (for SSIM and optical flow). */
  l64: Uint8Array;
  /** 16x16 RGB (for color difference). */
  rgb16: Uint8Array;
}

export interface FlowField {
  grid: number;
  /** dx, dy per grid point (pixels at 64x64 analysis scale). */
  vectors: Float32Array;
  meanMagnitude: number;
  meanDx: number;
  meanDy: number;
  /** Direction histogram (8 bins, magnitude-weighted, L1-normalized). */
  dirHist: Float32Array;
  /** Fraction of points whose LK solve converged. */
  validRatio: number;
}

export interface SimilarityMetrics {
  /** Normalized cross-correlation of brightness-normalized 32x32 luma (1 = identical). */
  ncc: number;
  /** SSIM on 64x64 luma (1 = identical). */
  ssim: number;
  phashDistance: number;
  dhashDistance: number;
  ahashDistance: number;
  /** Bhattacharyya distance of HSV histograms (0 = identical). */
  histDistance: number;
  /** Mean absolute RGB difference (0..255). */
  colorDiff: number;
  /** Absolute mean-brightness difference (0..255). */
  brightnessDiff: number;
  /** Edge-orientation histogram L1/2 distance (0 = identical). */
  edgeDistance: number;
}

export interface MotionContinuity {
  /** Mean endpoint error (px @64x64) between seam flow and natural flow. */
  endpointError: number;
  /** Cosine similarity of mean flow directions (1 = same direction). */
  directionCosine: number;
  /** Ratio of seam motion magnitude to natural motion magnitude. */
  magnitudeRatio: number;
  /** Direction-histogram similarity (1 = identical). */
  dirHistSimilarity: number;
  /** Mean motion magnitude of the natural transition (px/frame @64x64). */
  naturalMagnitude: number;
}

export interface VideoSeam {
  /** Frame that plays after the loop's last frame in the source (wrap target if perfect). */
  similarityToNatural: SimilarityMetrics;
  motion: MotionContinuity | null;
  /** 0..1 combined seam quality derived from the measurements above. */
  quality: number;
}

export interface AudioSeam {
  /** |x[end] - x[start]| at the wrap point vs natural continuation. */
  amplitudeJump: number;
  /** Natural one-sample step at the same position (reference). */
  naturalStep: number;
  /** Derivative (slope) mismatch at the wrap point. */
  slopeMismatch: number;
  /** NCC of the wrapped window vs the natural window around the seam (1 = seamless). */
  seamCorrelation: number;
  /** Phase difference (radians) of the dominant component across the seam. */
  phaseDifference: number;
  /** RMS level difference in dB between loop head and tail (25 ms windows). */
  rmsDiffDb: number;
  quality: number;
}

export type CandidateKind = 'periodic' | 'repeated-segment';
export type Stream = 'video' | 'audio' | 'combined';

export interface Boundaries {
  start: number;
  end: number;
}

export interface VideoCandidateDetail {
  fps: number;
  fpsSource: FpsSource;
  startFrame: number;
  /** Exclusive. */
  endFrame: number;
  frameCount: number;
  periodFrames: number;
  /** Mean similarity of matched frame pairs across the repetitions (full-frame-rate verification). */
  repeatSimilarity: SimilarityMetrics;
  /** Fraction of verification checkpoints that matched. */
  verifiedRatio: number;
  /** Motion pattern similarity between repetitions (1 = identical motion). */
  motionSimilarity: number;
  seam: VideoSeam;
  /** Seam measured at the originally detected (unrefined) start. */
  seamAtDetected: VideoSeam;
  /** Ratio of best period score to next-best non-adjacent (higher = more distinctive). */
  periodDistinctiveness: number;
}

export interface AudioCandidateDetail {
  sampleRate: number;
  startSample: number;
  endSample: number;
  /** Period in samples, sub-sample precision via parabolic interpolation. */
  periodSamples: number;
  /** Waveform NCC between repetitions at the refined lag. */
  waveformNcc: number;
  /** Cosine similarity of log-mel spectra between repetitions. */
  spectralSimilarity: number;
  /** Mean fingerprint bit error rate between repetitions (0 = identical, 0.5 = unrelated). */
  fingerprintBer: number;
  /** Gain ratio (dB) between repetition and source — detects volume differences. */
  gainDifferenceDb: number;
  verifiedRatio: number;
  seam: AudioSeam;
  seamAtDetected: AudioSeam;
}

export interface LoopCandidate {
  id: string;
  stream: Stream;
  kind: CandidateKind;
  /** Recommended (refined, seam-optimized) boundaries in seconds. */
  start: number;
  end: number;
  duration: number;
  /** Repetition period in seconds. For periodic loops equals duration. */
  period: number;
  /** Original detected boundaries before seam optimization. */
  detected: Boundaries;
  /** Coarse boundaries straight from the self-similarity analysis. */
  coarse: Boundaries & { period: number };
  /** Start time of each repetition (seconds). */
  occurrences: number[];
  repetitions: number;
  spanStart: number;
  spanEnd: number;
  /** Ranking score 0..1 built only from measured similarity/continuity values. */
  score: number;
  video?: VideoCandidateDetail;
  audio?: AudioCandidateDetail;
  sync?: { offsetSeconds: number; periodDifferenceSeconds: number; synchronized: boolean };
  relations: { nestedIn: string[]; overlaps: string[]; harmonicsMerged: number; duplicatesMerged: number };
  provenance: Record<string, Provenance>;
  /** For combined candidates: ids of the source candidates. */
  sources?: { video?: string; audio?: string };
}

export interface StageTiming {
  stage: string;
  ms: number;
}

export interface AnalysisResult {
  media: MediaInfo;
  settings: AnalysisSettings;
  video: LoopCandidate[];
  audio: LoopCandidate[];
  combined: LoopCandidate[];
  diagnostics: {
    videoSamples: number;
    videoSampleFps: number;
    audioFingerprintFrames: number;
    audioFeatureRate: number;
    timings: StageTiming[];
    notes: string[];
  };
  /** Downsampled envelopes for UI (timeline). */
  overview: {
    videoTimes: number[];
    videoMotion: number[];
    videoBrightness: number[];
    audioEnvelope: number[];
    audioEnvelopeRate: number;
  };
}

export type ProgressFn = (stage: number, stageName: string, fraction: number, detail?: string) => void;

export const STAGES = [
  'Initial media analysis',
  'Frame & audio extraction',
  'Fingerprint generation',
  'Candidate loop discovery',
  'Sequence comparison',
  'Motion continuity analysis',
  'Boundary refinement',
  'Final verification',
  'Results generation',
] as const;
