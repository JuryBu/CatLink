/**
 * Pure WebAudio multi-preset notification sound synthesizer + safe custom audio DataURL player.
 * Zero external audio assets, 400ms burst throttling, smooth click-free envelopes.
 */

export type NotificationSoundPreset = "classic" | "bubble" | "chime" | "custom" | "system";

export interface SoundPresetMeta {
  id: NotificationSoundPreset;
  label: string;
  description: string;
}

export const DEFAULT_SOUND_PRESET: NotificationSoundPreset = "classic";

export const SOUND_PRESET_META: Record<NotificationSoundPreset, SoundPresetMeta> = {
  classic: {
    id: "classic",
    label: "经典清脆双嘀",
    description: "清脆明亮两段短促提示音（默认）",
  },
  bubble: {
    id: "bubble",
    label: "轻盈水滴气泡",
    description: "顺滑上扬的水滴气泡质感",
  },
  chime: {
    id: "chime",
    label: "柔和双音风铃",
    description: "温润清透的 C6 + G6 和弦风铃",
  },
  custom: {
    id: "custom",
    label: "自定义提示音",
    description: "使用本地上传的短音频片段",
  },
  system: {
    id: "system",
    label: "跟随系统通知",
    description: "应用内静音，交由系统通知栏提示",
  },
};

export const SOUND_PRESET_LIST: readonly SoundPresetMeta[] = [
  SOUND_PRESET_META.classic,
  SOUND_PRESET_META.bubble,
  SOUND_PRESET_META.chime,
  SOUND_PRESET_META.custom,
  SOUND_PRESET_META.system,
];

const THROTTLE_MS = 400;
export const FOREGROUND_SOUND_MAX_AGE_MS = 15_000;
const MAX_CUSTOM_AUDIO_DATA_URL_LEN = 2 * 1024 * 1024;
const SAFE_AUDIO_DATA_URL_RE =
  /^data:audio\/(?:mpeg|mp3|wav|x-wav|wave|ogg|webm|mp4|aac|m4a|x-m4a|flac|opus);base64,[A-Za-z0-9+/=\s]+$/i;

let sharedAudioCtx: AudioContext | null = null;
let lastPlayedAtMs = 0;

export function sanitizeCustomAudioDataUrl(url: string | null | undefined): string | null {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > MAX_CUSTOM_AUDIO_DATA_URL_LEN) return null;
  if (!SAFE_AUDIO_DATA_URL_RE.test(trimmed)) return null;
  return trimmed;
}

function getSharedAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    sharedAudioCtx = new AudioCtx();
  }
  if (sharedAudioCtx.state === "suspended") {
    void sharedAudioCtx.resume().catch(() => {
      // ignore autoplay restriction
    });
  }
  return sharedAudioCtx;
}

function scheduleClassicPulse(
  ctx: AudioContext,
  startAt: number,
  durationSec: number,
  peakGain: number
): void {
  const baseFreq = 1568; // G6
  const harmonicFreq = 3136; // G7 gentle shimmer

  const master = ctx.createGain();
  master.gain.setValueAtTime(0.0001, startAt);
  master.gain.linearRampToValueAtTime(peakGain, startAt + 0.003);
  master.gain.setValueAtTime(peakGain * 0.92, startAt + Math.max(0.006, durationSec * 0.55));
  master.gain.exponentialRampToValueAtTime(0.0001, startAt + durationSec);
  master.connect(ctx.destination);

  const osc1 = ctx.createOscillator();
  osc1.type = "sine";
  osc1.frequency.setValueAtTime(baseFreq, startAt);
  osc1.connect(master);

  const harmGain = ctx.createGain();
  harmGain.gain.setValueAtTime(0.22, startAt);
  harmGain.connect(master);

  const osc2 = ctx.createOscillator();
  osc2.type = "sine";
  osc2.frequency.setValueAtTime(harmonicFreq, startAt);
  osc2.connect(harmGain);

  const stopAt = startAt + durationSec + 0.012;
  osc1.onended = () => {
    try {
      osc1.disconnect();
      osc2.disconnect();
      harmGain.disconnect();
      master.disconnect();
    } catch {
      // already disconnected
    }
  };

  osc1.start(startAt);
  osc2.start(startAt);
  osc1.stop(stopAt);
  osc2.stop(stopAt);
}

function playClassicSynthesized(): void {
  const ctx = getSharedAudioContext();
  if (!ctx) return;
  const t0 = ctx.currentTime + 0.005;
  // ~58ms crisp bright first beep + ~52ms gap + ~70ms crisp second beep (clearly audible without clipping)
  scheduleClassicPulse(ctx, t0, 0.058, 0.25);
  scheduleClassicPulse(ctx, t0 + 0.11, 0.070, 0.27);
}

function playBubbleSynthesized(): void {
  const ctx = getSharedAudioContext();
  if (!ctx) return;
  const t0 = ctx.currentTime + 0.005;
  const duration = 0.14;

  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(640, t0);
  osc.frequency.exponentialRampToValueAtTime(1320, t0 + duration);

  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.linearRampToValueAtTime(0.24, t0 + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.onended = () => {
    try {
      osc.disconnect();
      gain.disconnect();
    } catch {
      // ignore
    }
  };
  osc.start(t0);
  osc.stop(t0 + duration + 0.012);
}

function playChimeSynthesized(): void {
  const ctx = getSharedAudioContext();
  if (!ctx) return;
  const t0 = ctx.currentTime + 0.005;
  const notes: Array<{ freq: number; delay: number; dur: number; peak: number }> = [
    { freq: 1046.5, delay: 0, dur: 0.24, peak: 0.20 }, // C6
    { freq: 1567.98, delay: 0.085, dur: 0.30, peak: 0.19 }, // G6
  ];

  for (const n of notes) {
    const start = t0 + n.delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(n.freq, start);

    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.linearRampToValueAtTime(n.peak, start + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + n.dur);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.onended = () => {
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        // ignore
      }
    };
    osc.start(start);
    osc.stop(start + n.dur + 0.015);
  }
}

export function shouldPlayForegroundMessageSound(params: {
  soundEnabled: boolean;
  documentVisible: boolean;
  systemAudioSilenced?: boolean;
  messageCreatedAtMs?: number | null;
  nowMs?: number;
  maxAgeMs?: number;
}): boolean {
  if (!params.soundEnabled) return false;
  if (!params.documentVisible) return false;
  if (params.systemAudioSilenced) return false;
  const createdAt = params.messageCreatedAtMs;
  if (typeof createdAt === "number" && Number.isFinite(createdAt) && createdAt > 0) {
    const now = params.nowMs ?? Date.now();
    const limit = params.maxAgeMs ?? FOREGROUND_SOUND_MAX_AGE_MS;
    if (now - createdAt > limit) return false;
  }
  return true;
}

export function playNotificationSound(
  preset: NotificationSoundPreset = DEFAULT_SOUND_PRESET,
  customDataUrl?: string,
  options?: { bypassThrottle?: boolean }
): void {
  if (typeof window === "undefined") return;
  if (preset === "system") return;

  const nowMs = Date.now();
  if (!options?.bypassThrottle && nowMs - lastPlayedAtMs < THROTTLE_MS) {
    return;
  }
  lastPlayedAtMs = nowMs;

  try {
    if (preset === "custom") {
      const safeUrl = sanitizeCustomAudioDataUrl(customDataUrl);
      if (!safeUrl || typeof Audio === "undefined") {
        playClassicSynthesized();
        return;
      }
      const audio = new Audio(safeUrl);
      audio.volume = 0.78;
      const playResult = audio.play();
      if (playResult && typeof playResult.catch === "function") {
        void playResult.catch(() => {
          try {
            playClassicSynthesized();
          } catch {
            // ignore autoplay restriction
          }
        });
      }
      return;
    }

    if (preset === "bubble") {
      playBubbleSynthesized();
      return;
    }
    if (preset === "chime") {
      playChimeSynthesized();
      return;
    }
    playClassicSynthesized();
  } catch {
    // Ignore autoplay restriction or suspended audio hardware errors
  }
}
