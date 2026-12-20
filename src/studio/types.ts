/** Row shapes for the studio tables (camelCased by sql.ts). */
import type { Aspect, Look, PerformanceEmotion, Shot, Transition } from './cinema.js';
import type { SceneMove } from '../moves/types.js';
import type { ShotFeel } from '../musicvideo/songFeel.js';

export type StudioKind = 'AI_VIDEO' | 'MUSIC_VIDEO' | 'COMMERCIAL';
export type StudioStatus = 'DRAFT' | 'ASSEMBLING' | 'READY' | 'FAILED';
export const REVIEW_ISSUES = ['WEAK', 'OFF_STORY', 'OUT_OF_SCOPE', 'POOR_QUALITY', 'LIP_SYNC', 'TOO_AI', 'INCONSISTENT', 'TIMING', 'MISFIT'] as const;
export const REVIEW_FIXES = ['RETAKE', 'REWRITE_SCRIPT', 'SOFTER_DELIVERY', 'CHECK_CAST', 'TRIM', 'KEEP'] as const;

export interface TakeReview {
  status: 'RUNNING' | 'DONE' | 'FAILED';
  verdict?: 'GOOD' | 'FLAG';
  /** 1 (unusable) … 10 (broadcast ready). */
  score?: number;
  summary?: string;
  issues?: { kind: (typeof REVIEW_ISSUES)[number]; severity: 'high' | 'medium' | 'low'; detail: string }[];
  fixes?: { action: (typeof REVIEW_FIXES)[number]; label: string }[];
  at: string;
  /** The artist kept the take anyway: no red flag. */
  dismissedAt?: string | null;
  error?: string;
  /** Lessons this flag taught (studio/lessons.ts fingerprints): credited back on "keep anyway" / a passing fix. */
  lessons?: string[];
}

export type TakeStatus ='QUEUED' | 'KEYFRAME' | 'ANIMATING' | 'LIPSYNC' | 'STORING' | 'READY' | 'FAILED' | 'CANCELED';
export const ACTIVE_TAKE: readonly TakeStatus[] = ['QUEUED', 'KEYFRAME', 'ANIMATING', 'LIPSYNC', 'STORING'];

export interface Brief {
  /** AI video: the script / brief the shot list is planned from. */
  script?: string;
  /** Overall look and mood ("moody Lagos night, neon, rain"). */
  style?: string;
  /** Music video: where in the song the video starts (seconds). */
  songStart?: number;
}

export interface Finish {
  look: Look;
  /** 0-20; film grain strength. */
  grain: number;
  /** 2.39:1 bars on 16:9 output. */
  letterbox: boolean;
  /** Run the upscale model over each chosen take first. */
  enhance: boolean;
  /** 0-1; soundtrack level (AI video with uploaded music). */
  musicVolume: number;
  /** Master resolution: 1080p, or 2160p (4K) built from the upscaled takes. */
  resolution: '1080p' | '2160p';
  /** Integrated loudness of the master in LUFS (-14 = streaming standard, true peak -1 dBTP). */
  loudnessLufs: number;
  /** Music-video mastering desk (Master page, under the preview): applied to the song before loudness. */
  audio?: MasterAudio;
  /** Music videos: master only this part of the song (seconds after the song start); null = all of it. */
  range?: { start: number; end: number } | null;
  /** VeloBot's AI-master report (musicvideo/mastering.ts), shown on the master page. */
  aiReport?: unknown;
}

export interface MasterAudio {
  /** Input gain, dB (-12…+12). */
  gainDb: number;
  /** 3-band EQ, dB (-12…+12): low shelf 100 Hz, bell 1 kHz, high shelf 8 kHz. */
  lowDb: number;
  midDb: number;
  highDb: number;
  /** Glue compression 0 (off) … 1 (heavy). */
  compress: number;
  /** Stereo width 0 (mono) … 1 (as is) … 2 (wide). */
  width: number;
}

export const DEFAULT_MASTER_AUDIO: MasterAudio = { gainDb: 0, lowDb: 0, midDb: 0, highDb: 0, compress: 0, width: 1 };

/** ffmpeg filters for the mastering desk (empty when every control is neutral). */
export function masterAudioFilters(audio: MasterAudio | undefined): string[] {
  if (!audio) return [];
  const filters: string[] = [];
  if (audio.gainDb) filters.push(`volume=${audio.gainDb.toFixed(1)}dB`);
  if (audio.lowDb) filters.push(`bass=g=${audio.lowDb.toFixed(1)}:f=100:width_type=o:width=0.7`);
  if (audio.midDb) filters.push(`equalizer=f=1000:width_type=o:width=1.2:g=${audio.midDb.toFixed(1)}`);
  if (audio.highDb) filters.push(`treble=g=${audio.highDb.toFixed(1)}:f=8000:width_type=o:width=0.7`);
  if (audio.compress > 0) {
    // Glue: gentle ratio, slow attack so transients survive; heavier = lower threshold + higher ratio.
    const threshold = -10 - audio.compress * 14;
    const ratio = 1.5 + audio.compress * 2.5;
    filters.push(`acompressor=threshold=${threshold.toFixed(1)}dB:ratio=${ratio.toFixed(2)}:attack=25:release=180:makeup=${(1 + audio.compress * 2).toFixed(2)}`);
  }
  if (Math.abs(audio.width - 1) > 0.01) filters.push(`extrastereo=m=${audio.width.toFixed(2)}:c=false`);
  return filters;
}

// AI enhance is the paid upscale on every shot: opt-in, never on by default.
export const DEFAULT_FINISH: Finish = { look: 'filmic', grain: 6, letterbox: false, enhance: false, musicVolume: 1, resolution: '1080p', loudnessLufs: -14 };

export interface Identity {
  profile: string;
  photoAssetIds: string[];
  notes: string;
  samePerson: boolean;
  analyzedAt: string;
  engine: string;
}

export interface LogEntry {
  at: string;
  stage: string;
  engine: string;
  ms: number;
  detail?: string;
}

export interface ProjectRow {
  id: string;
  workspaceId: string;
  createdById: string | null;
  kind: StudioKind;
  title: string;
  status: StudioStatus;
  aspect: Aspect;
  brief: Brief;
  identity: Identity | null;
  consentAt: Date | null;
  consentIp: string | null;
  musicAssetId: string | null;
  finish: Partial<Finish>;
  progress: number;
  stage: string | null;
  outputKey: string | null;
  thumbKey: string | null;
  outputDuration: number | null;
  outputSize: string | null;
  /** Tags written into the film's MP4 (projects/exports.ts), incl. its download name. */
  outputDetails?: { fileName?: string | undefined } | null;
  assemblyReservationId: string | null;
  tokensCharged: number;
  cancelRequested: boolean;
  /** With cancelRequested: keep what's done as a playable preview (migration 020). */
  cancelKeep?: boolean;
  error: string | null;
  engineLog: LogEntry[];
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
  /** The project's own video models (mig 058); empty = the platform defaults. */
  modelPicks?: Partial<Record<'imageToVideo' | 'textToVideo' | 'referenceVideo', string>> | null;
}

export interface AssetRow {
  id: string;
  projectId: string;
  workspaceId: string;
  role: 'PHOTO' | 'MUSIC' | 'VIDEO' | 'SFX' | 'MIX' | 'VOICE';
  key: string;
  name: string;
  contentType: string;
  size: string;
  meta: {
    width?: number;
    height?: number;
    durationSec?: number;
    subject?: boolean;
    caption?: string;
    /** Songs: the light MP3 copy capture links play (musicvideo/lightSong.ts), its size, who made it. */
    lightKey?: string;
    lightSize?: number;
    lightBy?: 'AUTO' | 'USER';
    /** Songs: why the last light copy failed (shown with the capture panel's song check). */
    lightFailed?: string;
  };
  status: 'PENDING' | 'READY';
  createdAt: Date;
}

export interface SceneRow {
  id: string;
  projectId: string;
  position: number;
  description: string;
  prompt: string | null;
  shot: Shot;
  transition: Transition;
  durationSec: number;
  featuresSubject: boolean;
  lipSync: boolean;
  photoAssetIds: string[];
  selectedTakeId: string | null;
  /** Music video director (migration 004). */
  kind: 'INTRO' | 'STORY' | 'OUTRO';
  /** The artist's names for the scene (migration 038); labels only. */
  title?: string;
  subtitle?: string;
  characterIds: string[];
  costume: string | null;
  /** Music videos: the venue it is shot at (mv_sets, mig 077). */
  venueId?: string | null;
  location: string | null;
  timeOfDay: string | null;
  /** Music videos: what the picked ideas add to this scene only, and what was offered (musicvideo/ideasPlan.ts, mig 081). */
  setting?: import('../musicvideo/ideasPlan.js').SceneSetting | null;
  ideas?: import('../musicvideo/ideasPlan.js').SceneIdeas | null;
  lyric: string | null;
  /** MANUAL = the artist's transition; AI = chosen from the music at stitch time. */
  transitionMode: 'MANUAL' | 'AI';
  /** Music videos: burn the lyric subtitles over this scene (when subtitles are on). */
  subtitles?: boolean;
  /** Music videos: how this scene's lyrics are drawn (musicvideo/lyricStyles.ts; null = the project's). */
  lyricStyle?: string | null;
  /** Music videos: this scene's own lyric look, tweaked in full (lyricStyles.ts LyricLook, migration 074). */
  lyricLook?: unknown;
  /** Music videos: where this scene's lyrics were dragged on the picture (migration 075; null = the video's). */
  lyricPlace?: unknown;
  /** Music videos: one scene = one shot: advice, the director's split, or "keep as one" (migration 065). */
  split?: import('../musicvideo/shotSplit.js').SplitState | null;
  /** The creator's reference video for this scene (migration 051): see sceneReference.ts. */
  reference?: import('./sceneReference.js').SceneReference | null;
  /** CapCut-style clip edits (migration 016): see clipEdits.ts. */
  edits?: unknown;
  /** Music videos (migration 017): how the scene relates to the song. */
  mode?: 'PERFORMANCE' | 'NARRATIVE' | 'BROLL' | null;
  /** Lip-synced scenes (migration 018): how the line is delivered + how far (1-3). */
  emotion?: PerformanceEmotion | null;
  intensity?: number | null;
  /** Commercials (migration 025): the scene's spoken line (VOICE asset), mixed in at the master. */
  voiceAssetId?: string | null;
  /** Performance moves on the scene's characters (migration 028), woven into the prompt. */
  moves?: SceneMove[];
  approvedAt: Date | null;
  shotApprovedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Everything a take needs, frozen when it was requested. */
export interface TakeSpec {
  kind: StudioKind;
  aspect: Aspect;
  description: string;
  prompt: string;
  shot: Shot;
  durationSec: number;
  featuresSubject: boolean;
  lipSync: boolean;
  style?: string | undefined;
  identityProfile?: string | undefined;
  /** Reference photos of the creator (R2 keys). */
  identityKeys: string[];
  /**
   * Music videos: each on-screen character's photos, kept per person (R2 keys, best first),
   * so the video model gets one identity reference element per character, not a pooled set.
   */
  /** `captured`: the keys start with frames of their real face from a performance capture (they lead). */
  identityElements?: { name: string; keys: string[]; expressions?: string[] | undefined; captured?: boolean | undefined }[] | undefined;
  /** Scene photo to start from (R2 key), if any. */
  sceneKey?: string | undefined;
  /**
   * `sceneKey` is a real photo of the venue (the artist's, possibly from another scene at the same
   * place) and the cast is drawn into it: the keyframe takes the place from it and no person.
   */
  sceneIsVenue?: boolean | undefined;
  /** Music videos: the venue and time of day, held the same in every scene shot there. */
  venue?: string | undefined;
  /** The venue is one of the project's own (Venues & props): its description is the set. */
  venueFixed?: boolean | undefined;
  /** Photos of the props the script names (Venues & props, accessories): the first frame shows exactly those. */
  propKeys?: { name: string; key: string }[] | undefined;
  /** Story shots: how this person's own face shows feeling, from their real recordings. */
  expression?: string | undefined;
  /** Music videos: what the cast wears in this scene, word for word (never trimmed from a prompt). */
  wardrobe?: string | undefined;
  /** The location reference is a made design of the set (Venues & props): its layout, never its rendering. */
  venueDesign?: boolean | undefined;
  /** Photos of the cast's outfits (music videos): wardrobe-only references for the first frame. */
  wardrobeKeys?: string[] | undefined;
  /** Lip-synced shots: how the singer really sings, studied from their own videos (mouth, brows, head). */
  singing?: string | undefined;
  /** Music videos: how the cast really move at this moment of the song (their vibe recordings). */
  movement?: string | undefined;
  /** A slice of a cast member's real vibe recording at this shot's song time: a motion reference (body movement only). */
  motionRef?: { name: string; key: string; from: number; seconds: number } | undefined;
  /** Music video lip sync: song key + where this scene sits in it. */
  music?:
    | {
        key: string;
        start: number;
        /** Sung lines under this shot, seconds from the shot start: the mouth only moves inside these. */
        vocals?: { start: number; end: number }[] | undefined;
      }
    | undefined;
  /** Music videos: the words sung under this shot (lip-synced shots). */
  lyric?: string | undefined;
  /** Lip-synced shots: delivery (face in the base video, emotion + temperature for the expressive lip sync). */
  /** `articulation`: how wide the singer's own mouth opens on these lines (0-1, measured in their performance capture). */
  performance?: { emotion: PerformanceEmotion | null; intensity: number; articulation?: number | undefined } | undefined;
  /**
   * Post-processing: this take is an edit of another take's finished video
   * (remove on-screen text, match a character's photos, fix artifacts…).
   * No keyframe / animation: the edit model works on `sourceVideoKey`, then
   * lip sync re-runs when `lipSync` is set.
   */
  edit?:
    | {
        sourceTakeId: string;
        sourceVideoKey: string;
        seconds: number;
        /** 'camera' = a re-shoot camera move (studio/reshoot.ts): the same moment filmed with a real move. */
        kind: 'remove-text' | 'likeness' | 'fix-artifacts' | 'custom' | 'camera';
        /** The re-shoot move (kind 'camera'). */
        camera?: string | undefined;
        instruction: string;
        /** Reference photos for "look more like" (R2 keys, best first). */
        referenceKeys: string[];
      }
    | undefined;
  /** Music videos: the song under this shot (tempo, section, energy). */
  rhythm?: { bpm: number | null; section: string; energy: number; hits?: number[]; bars?: number[]; feel?: ShotFeel } | undefined;
  /** Dancing, vibing or playing on screen (not lip-synced): the music under the shot, for engines that take audio. */
  groove?: { key: string; start: number; kind: 'dance' | 'instrument' } | undefined;
  /** Beat alignment of the finished clip (studio/beatAlign.ts): where the scene starts inside it. */
  align?: { trimIn: number; gain: number } | undefined;
  /** Music videos: who is on screen and where it is shot (the artist's cast background + location, or the song's regional cue). */
  place?: string | undefined;
  /** Music videos: bold, sharp AI camera work (creative mode). */
  creative?: boolean | undefined;
  /** Music videos: how hard the camera works (natural / bold / wild, studio/cinema.ts CAMERA_ENERGY). */
  energy?: 'natural' | 'bold' | 'wild' | undefined;
  /** The video's opening shot: built to stop the scroll. */
  hook?: boolean | undefined;
  /** The video's look: real people (default) or an animated style (studio/cinema.ts VISUAL_STYLES). */
  visual?: 'human' | 'animated-3d' | 'anime' | 'cartoon' | 'comic' | 'clay' | undefined;
  /** Music videos: pop short-film performance standard in every prompt. */
  musicVideo?: boolean | undefined;
  /** @me with a trained identity model: keyframes come from the likeness model (sharper identity). */
  likeness?: { loraKey: string; triggerWord: string } | undefined;
  /** The project's own video models when the take was asked for (studio/videoModels.ts withModelPicks). */
  modelPicks?: Partial<Record<'imageToVideo' | 'textToVideo' | 'referenceVideo', string>> | undefined;
  /** Corrections learned from earlier flagged shots (studio/lessons.ts), at most 3, frozen at request time. */
  lessons?: string[] | undefined;
  /** "Fix this issue": the flagged take this one fixes, and the lessons its review taught. */
  fixOf?: { takeId: string; lessons: string[] } | undefined;
  /** Music videos: the production look (natural premium, or glossy glam). */
  look?: 'natural' | 'glossy' | undefined;
  /** Lip-synced performances: generated from the vocal (sung, the default) or filmed then lip-synced. */
  performanceEngine?: 'sung' | 'filmed' | undefined;
  /** The camera moves of the shots either side (the motion carries through each cut). */
  flow?: { before: string | null; after: string | null } | undefined;
}

export interface TakeRow {
  id: string;
  sceneId: string;
  projectId: string;
  workspaceId: string;
  status: TakeStatus;
  spec: TakeSpec;
  falRequest: { stage: string; endpoint: string; requestId: string; statusUrl: string; responseUrl: string } | null;
  /** Paid fal.ai results by stage, kept so a resumed take never pays twice. */
  outputs: Record<string, unknown>;
  keyframeKey: string | null;
  /** VeloBot's review of a finished music-video take (migration 022, musicvideo/review.ts). */
  review?: TakeReview | null;
  videoKey: string | null;
  thumbKey: string | null;
  durationSec: number | null;
  cost: number;
  reservationId: string | null;
  settled: boolean;
  engine: string | null;
  error: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}
