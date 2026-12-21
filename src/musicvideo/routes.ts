/**
 * /api/v1/workspaces/:workspaceId/music-videos  (music video director)
 *
 *   GET    /                                   list
 *   POST   /                                   { title, aspect } create
 *   GET    /:projectId                         everything (studio view + director state)
 *   PATCH  /:projectId/song                    title, aspect, genre, vision, mood, leadAct   [SONG]
 *   POST   /:projectId/lyrics                  { hint? } transcribe sung lyrics (token-gated) [SONG, SOUND]
 *   POST   /:projectId/lyrics/polish           { lines, samples } artist's lines → fix the rest, detect languages
 *   DELETE /:projectId/characters/:id/media/:assetId  remove one photo / video
 *   POST   /:projectId/characters/detect    { assetIds } find people, estimate looks + roles (token-gated)
 *   POST   /:projectId/characters/bulk      { people } add several characters at once
 *   PUT    /:projectId/lyrics                  { lines } artist corrections
 *   PUT    /:projectId/audio                   { edits, loudnessLufs } DAW edit list          [SOUND; MASTER: loudness]
 *   POST   /:projectId/audio/render            render the mix (token-gated)                   [SOUND]
 *   PUT    /:projectId/audio/clips             { clips } storyboard events → render mix       [STORYBOARD, SHOOT]
 *   GET    /:projectId/audio/source            ?assetId — the original song's (or an imported track's) bytes (Web Audio editing)
 *   POST   /:projectId/characters              add                                            [CHARACTERS]
 *   PATCH  /:projectId/characters/:id          edit (re-opens its approval)
 *   DELETE /:projectId/characters/:id
 *   POST   /:projectId/characters/:id/consent  the artist's permission record
 *   POST   /:projectId/characters/:id/cast     AI casting sheet (token-gated)
 *   POST   /:projectId/characters/:id/approve
 *   POST   /:projectId/characters/paste            { code } paste a shared character ID (single use, clones it here)
 *   GET    /:projectId/characters/:id/shares   the IDs made for this character
 *   POST   /:projectId/characters/:id/shares   a new single-use, hashed character ID (code shown once)
 *   POST   /:projectId/characters/:id/shares/:shareId/revoke   unused: stops it; pasted: removes the copy (48 h)
 *   POST   /:projectId/scenes                  add a scene idea                               [SCENES, STORYBOARD]
 *   PUT    /:projectId/scenes/order            { order: sceneIds }
 *   PATCH  /:projectId/scenes/:sceneId         edit (re-opens its approval)
 *   DELETE /:projectId/scenes/:sceneId         (intro / outro can't be deleted)
 *   POST   /:projectId/scenes/:sceneId/expand  director plans it ({ notes } to steer) (token-gated)
 *   POST   /:projectId/scenes/:sceneId/approve
 *   POST   /:projectId/scenes/approve-all      every planned scene at once
 *   POST   /:projectId/messages                { message } director's room (token-gated)    [DISCUSSION]
 *   POST   /:projectId/messages/:messageId/proposals/:proposalId/apply
 *   POST   /:projectId/messages/:messageId/titles/apply   use the director's proposed opening titles
 *   PUT    /:projectId/titles                  opening titles (credits, label, story cards)   [any stage]
 *   PUT    /:projectId/direction               performance share, pace, lyric approach        [any stage]
 *   POST   /:projectId/scenes/lock-to-song     re-time scenes to bars + real lyrics (free)
 *   POST   /:projectId/storyboard              { sceneCount } final timeline (token-gated)   [STORYBOARD]
 *   POST   /:projectId/stages/:stage/approve   approve the current stage → next unlocks
 *   POST   /:projectId/stages/:stage/open      jump to any stage (completes the ones in between when they're ready)
 *   POST   /:projectId/stages/:stage/reopen    go back (clears later approvals)
 *   POST   /:projectId/scenes/:sceneId/shoot   { takes, dryRun } any scene, any order           [SHOOT]
 *   POST   /:projectId/scenes/:sceneId/approve-shot
 *   POST   /:projectId/auto                    { dryRun } "I trust your judgement"
 *   POST   /:projectId/master                  { finish, dryRun } final cut                   [MASTER]
 *
 * Uploads (song, photos, videos, effect audio), take picking, cancel and
 * delete use the studio routes: /workspaces/:workspaceId/studio/:projectId/…
 */
import { LYRIC_STYLES, lyricLookSchema, lyricPlaceSchema } from './lyricStyles.js';
import { pipeline } from 'node:stream/promises';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { categorySchema } from '../config/categories.js';
import { authenticate, requireAuth } from '../middleware/authenticate.js';
import { validate, validBody, validParams, validQuery } from '../middleware/validate.js';
import { PERFORMANCE_EMOTION_IDS, SHOT_IDS, TRANSITION_IDS, VISUAL_STYLE_IDS } from '../studio/cinema.js';
import { finishSchema } from '../studio/schemas.js';
import { titleCase } from '../utils/names.js';
import * as characterLook from './characterLook.js';
import * as characterShare from './characterShare.js';
import * as identityCapture from './identityCapture.js';
import * as release from './release.js';
import * as photos from './photos.js';
import * as quickClip from './quickClip.js';
import * as rangeExport from './rangeExport.js';
import * as autoCut from './autoTransitions.js';
import * as prologue from './prologue.js';
import * as god from './godMode.js';
import * as remix from './remix.js';
import * as sceneTools from './sceneTools.js';
import * as sets from './sets.js';
import { setVenueScenes, venuesFromScripts } from './venuePlan.js';
import * as ideas from './ideas.js';
import * as preflight from './preflight.js';
import { closeGaps, fitSync } from './fitSync.js';
import * as textCard from './textCard.js';
import * as versions from './versions.js';
import * as intake from './intake.js';
import * as capture from './capture.js';
import * as cleanup from '../handover/cleanup.js';
import * as handover from '../handover/service.js';
import * as studioModels from '../studio/videoModels.js';
import * as lyricVideo from './lyricVideo.js';
import { AppError } from '../utils/AppError.js';
import * as director from './service.js';
import { projectVersion } from '../studio/version.js';
import { directionSchema } from './songmap.js';
import { titlesSchema } from './titles.js';

const uuid = z.uuid();
const text = (max: number) => z.string().trim().max(max);
/** Song titles, artist and character names: always capitalised. */
const named = (max: number, message = 'Required') => text(max).min(1, { error: message }).transform(titleCase);
const workspaceParams = z.strictObject({ workspaceId: uuid });
const projectParams = workspaceParams.extend({ projectId: uuid });
const characterParams = projectParams.extend({ characterId: uuid });
const sceneParams = projectParams.extend({ sceneId: uuid });
const stageParams = projectParams.extend({ stage: z.enum(director.STAGES) });
const proposalParams = projectParams.extend({ messageId: uuid, proposalId: uuid });
const ASPECT = z.enum(['16:9', '9:16', '1:1']);

const createSchema = z.strictObject({
  title: named(120, 'Enter the song title'),
  artistName: named(120, 'Enter the artist or band name'),
  aspect: ASPECT.default('16:9'),
  /** Industry focus: chosen before the project exists (filters on the projects page). */
  category: categorySchema,
  /** The look, chosen at the start: real people or an animated style (changeable later in the options). */
  visualStyle: z.enum(VISUAL_STYLE_IDS).default('human'),
});
/** Projects page filters: category, whose work, and the order. */
const listQuery = z.strictObject({
  category: categorySchema.optional(),
  scope: z.enum(['all', 'mine', 'shared']).default('all'),
  sort: z.enum(['updated', 'created', 'size', 'title']).default('updated'),
});
const songSchema = z.strictObject({
  title: named(120, 'Enter the song title').optional(),
  artistName: named(120, 'Enter the artist or band name').optional(),
  aspect: ASPECT.optional(),
  genre: text(60).optional(),
  vision: text(4000).optional(),
  mood: text(200).optional(),
  leadAct: z.enum(['SOLO', 'DUO', 'TRIO', 'GROUP']).optional(),
});
const lyricsSchema = z.strictObject({ lines: z.array(z.strictObject({ start: z.number().min(0).max(1200), end: z.number().min(0).max(1200), text: text(300) })).max(600) });
const range = { start: z.number().min(0).max(1200), end: z.number().min(0).max(1200) };
/** A channel strip (see TrackFx in audio.ts). */
const fxSchema = z.strictObject({
  pan: z.number().min(-1).max(1).optional(),
  width: z.number().min(0).max(2).optional(),
  lowDb: z.number().min(-12).max(12).optional(),
  midDb: z.number().min(-12).max(12).optional(),
  midHz: z.number().min(200).max(6000).optional(),
  highDb: z.number().min(-12).max(12).optional(),
  highpassHz: z.number().min(0).max(2000).optional(),
  lowpassHz: z.number().min(0).max(20000).optional(),
  denoise: z.number().min(0).max(1).optional(),
});
const trackSchema = z.strictObject({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  gainDb: z.number().min(-60).max(12),
  muted: z.boolean().optional(),
  fx: fxSchema.optional(),
});
const audioSchema = z.strictObject({
  edits: z.strictObject({
    regions: z
      .array(
        z
          .strictObject({
            id: text(64),
            op: z.enum(['gain', 'cut', 'swap', 'fadein', 'fadeout']),
            ...range,
            gainDb: z.number().min(-60).max(12).optional(),
            swapWith: z.strictObject(range).optional(),
          })
          .refine((region) => region.end > region.start, { error: 'A region must end after it starts' }),
      )
      .max(60),
    layers: z
      .array(
        z.strictObject({
          id: text(64),
          assetId: uuid,
          at: z.number().min(0).max(1200),
          gainDb: z.number().min(-60).max(12).default(-6),
          trimStart: z.number().min(0).max(1200).default(0),
          trimEnd: z.number().min(0).max(1200).default(0),
          fadeIn: z.number().min(0).max(30).default(0.5),
          fadeOut: z.number().min(0).max(30).default(0.5),
          track: text(64).optional(),
          muted: z.boolean().optional(),
        }),
      )
      .max(200),
    gainDb: z.number().min(-24).max(12).optional(),
    // The storyboard arrangement / imported tracks ride along unchanged (a Sound-stage save drops the clips).
    clips: z.array(z.unknown()).optional(),
    tracks: z.array(trackSchema).max(16).optional(),
    musicFx: fxSchema.optional(),
    overlayFx: fxSchema.optional(),
  }),
  loudnessLufs: z.number().min(-30).max(-6).optional(),
});
const attributes = z.strictObject({
  gender: text(40).optional(),
  ageRange: text(40).optional(),
  heightCm: z.number().int().min(50, { error: 'Height is in centimetres (e.g. 178)' }).max(272, { error: 'Height is in centimetres (e.g. 178)' }).optional(),
  build: text(80).optional(),
  skinTone: text(80).optional(),
  hairStyle: text(120).optional(),
  hairColor: text(60).optional(),
  hairLength: text(60).optional(),
  bald: z.boolean().optional(),
  facialHair: text(120).optional(),
  eyes: text(80).optional(),
  marks: text(300).optional(),
  glamLevel: z.number().int().min(0).max(5).optional(),
  persona: text(400).optional(),
  signatureMoves: text(400).optional(),
  accessories: text(300).optional(),
  notes: text(1000).optional(),
});
const costume = z.strictObject({ id: text(64).optional(), name: text(80).min(1), description: text(800).min(3), palette: text(120).optional(), accessories: text(300).optional(), footwear: text(120).optional(), photoAssetId: uuid.optional() });
const ROLE = z.enum(['LEAD', 'CO_LEAD', 'SECOND_LEAD', 'VIXEN', 'SUPPORTING', 'DANCER', 'EXTRA']);
const characterSchema = z.strictObject({
  role: ROLE.optional(),
  name: named(80, 'Give the character a name').optional(),
  isArtist: z.boolean().optional(),
  attributes: attributes.optional(),
  costumes: z.array(costume).max(12).optional(),
  mediaAssetIds: z.array(uuid).max(30).optional(),
  profile: text(director.PROFILE_MAX).optional(),
  prompt: text(director.PROMPT_MAX).optional(),
});
const newCharacterSchema = characterSchema.extend({ role: ROLE, name: named(80, 'Give the character a name') });
const sceneSchema = z.strictObject({
  title: z.string().trim().max(80).optional(),
  subtitle: z.string().trim().max(120).optional(),
  description: text(1000).min(3).optional(),
  prompt: text(2000).optional(),
  shot: z.enum(SHOT_IDS).optional(),
  transition: z.enum(TRANSITION_IDS).optional(),
  durationSec: z.number().min(1).max(10).optional(),
  characterIds: z.array(uuid).max(8).optional(),
  costume: text(500).optional(),
  location: text(200).optional(),
  timeOfDay: text(24).optional(),
  lyric: text(300).optional(),
  lipSync: z.boolean().optional(),
  transitionMode: z.enum(['MANUAL', 'AI']).optional(),
  mode: z.enum(['PERFORMANCE', 'NARRATIVE', 'BROLL']).optional(),
  emotion: z.enum(PERFORMANCE_EMOTION_IDS).nullable().optional(),
  intensity: z.number().int().min(1).max(3).optional(),
  /** The venue (Venues & props) it is shot at; null clears it. */
  venueId: uuid.nullable().optional(),
});
const messageTitlesParams = projectParams.extend({ messageId: uuid });
const directionBody = directionSchema.partial().strict();
const newSceneSchema = sceneSchema.extend({ description: text(1000).min(3), afterSceneId: uuid.optional() });
const orderSchema = z.strictObject({ order: z.array(uuid).max(120) });
const expandSchema = z.strictObject({ notes: text(1000).optional() });
const messageSchema = z.strictObject({ message: text(3000).min(2) });
const storyboardSchema = z.strictObject({ sceneCount: z.number().int().min(3).max(60).optional() });
const shootSchema = z.strictObject({ takes: z.number().int().min(1).max(4).default(1), dryRun: z.boolean().default(false) });
const autoSchema = z.strictObject({ dryRun: z.boolean().default(false) });
const masterSchema = z.strictObject({ finish: finishSchema.optional(), dryRun: z.boolean().default(false), ignoreFlops: z.boolean().default(false) });

export const musicVideoRouter: Router = Router({ mergeParams: true });
musicVideoRouter.use(authenticate);

type Handler = (req: Request, res: Response) => Promise<unknown>;
const send = (handler: Handler) => async (req: Request, res: Response) => {
  res.json(await handler(req, res));
};
const p = <S extends z.ZodType>(res: Response, schema: S) => validParams(res, schema);

musicVideoRouter.get('/', validate({ params: workspaceParams, query: listQuery }), send(async (req, res) => ({
  items: await director.list(requireAuth(req), p(res, workspaceParams).workspaceId, validQuery(res, listQuery)),
})));
musicVideoRouter.post('/', validate({ params: workspaceParams, body: createSchema }), send(async (req, res) => ({ project: await director.create(requireAuth(req), p(res, workspaceParams).workspaceId, validBody(req, createSchema)) })));

/** The change fingerprint: pages poll this and reload the project only when it changes. */
musicVideoRouter.get('/:projectId/version', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  await director.access(requireAuth(req), workspaceId, false);
  return { version: await projectVersion(workspaceId, projectId) };
}));
musicVideoRouter.get('/:projectId', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.view(requireAuth(req), workspaceId, projectId) };
}));
musicVideoRouter.patch('/:projectId/song', validate({ params: projectParams, body: songSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.updateSong(requireAuth(req), workspaceId, projectId, validBody(req, songSchema)) };
}));
// The artist's lines: a few samples (spelling hints) or the full lyrics (kept word for word, timed to the song).
const transcribeSchema = z.strictObject({ hint: text(8000).optional() }).optional();
musicVideoRouter.post('/:projectId/lyrics', validate({ params: projectParams, body: transcribeSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.transcribeLyrics(requireAuth(req), workspaceId, projectId, validBody(req, transcribeSchema)?.hint) };
}));
const polishSchema = lyricsSchema.extend({ samples: text(4000).min(3, { error: 'Write at least one line of the lyrics yourself' }) });
musicVideoRouter.post('/:projectId/lyrics/polish', validate({ params: projectParams, body: polishSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, polishSchema);
  return director.polishWithSamples(requireAuth(req), workspaceId, projectId, body.lines, body.samples);
}));
const smartLyricsSchema = z.strictObject({ corrections: z.array(z.strictObject({ index: z.number().int().min(0), text: text(300).min(1) })).min(1).max(100) });
musicVideoRouter.post('/:projectId/lyrics/proofread', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return director.proofread(requireAuth(req), workspaceId, projectId);
}));
musicVideoRouter.post('/:projectId/lyrics/smart-correct', validate({ params: projectParams, body: smartLyricsSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return director.smartCorrectLyrics(requireAuth(req), workspaceId, projectId, validBody(req, smartLyricsSchema).corrections);
}));
const smartSaveSchema = lyricsSchema.extend({ pairs: z.array(z.strictObject({ index: z.number().int().min(0), before: text(300), after: text(300).min(1) })).max(100).default([]), ai: z.boolean().default(false) });
musicVideoRouter.post('/:projectId/lyrics/smart-save', validate({ params: projectParams, body: smartSaveSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, smartSaveSchema);
  return director.smartSaveLyrics(requireAuth(req), workspaceId, projectId, body.lines, body.pairs, body.ai);
}));
const subtitlesSchema = z
  .strictObject({ on: z.boolean().optional(), style: z.enum(LYRIC_STYLES).nullable().optional(), look: lyricLookSchema.nullable().optional() })
  .refine((body) => body.on !== undefined || body.style !== undefined || body.look !== undefined, { error: 'Send on, style and/or look' });
musicVideoRouter.put('/:projectId/scenes/:sceneId/subtitles', validate({ params: sceneParams, body: subtitlesSchema }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  const body = validBody(req, subtitlesSchema);
  return { project: await director.setSceneSubtitles(requireAuth(req), workspaceId, projectId, sceneId, body.on, body.style, body.look) };
}));
const lyricLookBody = z.strictObject({ look: lyricLookSchema.nullable(), everyScene: z.boolean().default(false) });
musicVideoRouter.put('/:projectId/lyrics/look', validate({ params: projectParams, body: lyricLookBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, lyricLookBody);
  return { project: await director.setLyricLook(requireAuth(req), workspaceId, projectId, body.look, body.everyScene) };
}));
/** Where the lyrics sit on the picture (dragged on the monitor): the whole video's, or one scene's. */
const lyricPlaceBody = z.strictObject({ place: lyricPlaceSchema.nullable(), sceneId: uuid.nullable().default(null) });
musicVideoRouter.put('/:projectId/lyrics/place', validate({ params: projectParams, body: lyricPlaceBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, lyricPlaceBody);
  return { project: await director.setLyricPlace(requireAuth(req), workspaceId, projectId, body.place, body.sceneId) };
}));
musicVideoRouter.get('/:projectId/lyrics/on-video', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return director.lyricsOnVideo(requireAuth(req), workspaceId, projectId);
}));
musicVideoRouter.put('/:projectId/lyrics', validate({ params: projectParams, body: lyricsSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.updateLyrics(requireAuth(req), workspaceId, projectId, validBody(req, lyricsSchema).lines) };
}));
musicVideoRouter.put('/:projectId/audio', validate({ params: projectParams, body: audioSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, audioSchema);
  return { project: await director.saveAudio(requireAuth(req), workspaceId, projectId, { ...body.edits, clips: undefined }, body.loudnessLufs) };
}));
musicVideoRouter.post('/:projectId/audio/render', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.renderAudio(requireAuth(req), workspaceId, projectId) };
}));

musicVideoRouter.post('/:projectId/characters', validate({ params: projectParams, body: newCharacterSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.addCharacter(requireAuth(req), workspaceId, projectId, validBody(req, newCharacterSchema)) };
}));
musicVideoRouter.patch('/:projectId/characters/:characterId', validate({ params: characterParams, body: characterSchema }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return { project: await director.updateCharacter(requireAuth(req), workspaceId, projectId, characterId, validBody(req, characterSchema)) };
}));
musicVideoRouter.delete('/:projectId/characters/:characterId', validate({ params: characterParams }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return { project: await director.deleteCharacter(requireAuth(req), workspaceId, projectId, characterId) };
}));
/* Character IDs: single-use, hashed share codes; pasting clones the character here; the owner can revoke for 48 h. */
/* Load a shared character: by code, or (sent to you by exchange ID) from your inbox; as a new character or onto one you have. */
const pasteSchema = z
  .strictObject({ code: z.string().trim().min(10).max(60).optional(), shareId: uuid.optional(), targetCharacterId: uuid.optional() })
  .refine((body) => Boolean(body.code) !== Boolean(body.shareId), { error: 'Paste a character ID (or pick a character sent to you).' });
musicVideoRouter.post('/:projectId/characters/paste', validate({ params: projectParams, body: pasteSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return characterShare.redeemShare(requireAuth(req), workspaceId, projectId, validBody(req, pasteSchema));
}));
musicVideoRouter.get('/:projectId/characters/:characterId/shares', validate({ params: characterParams }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return characterShare.listShares(requireAuth(req), workspaceId, projectId, characterId);
}));
const shareCreateSchema = z.strictObject({ exchangeId: text(40).min(6).optional() });
musicVideoRouter.post('/:projectId/characters/:characterId/shares', validate({ params: characterParams, body: shareCreateSchema }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return characterShare.createShare(requireAuth(req), workspaceId, projectId, characterId, validBody(req, shareCreateSchema));
}));
const shareParams = characterParams.extend({ shareId: uuid });
musicVideoRouter.post('/:projectId/characters/:characterId/shares/:shareId/revoke', validate({ params: shareParams }), send(async (req, res) => {
  const { workspaceId, projectId, characterId, shareId } = p(res, shareParams);
  return characterShare.revokeShare(requireAuth(req), workspaceId, projectId, characterId, shareId);
}));
const detectSchema = z.strictObject({ assetIds: z.array(uuid).min(1).max(40) });
musicVideoRouter.post('/:projectId/characters/detect', validate({ params: projectParams, body: detectSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return director.detectCast(requireAuth(req), workspaceId, projectId, validBody(req, detectSchema).assetIds);
}));
const bulkSchema = z.strictObject({ people: z.array(newCharacterSchema).min(1).max(24) });
musicVideoRouter.post('/:projectId/characters/bulk', validate({ params: projectParams, body: bulkSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.addCharacters(requireAuth(req), workspaceId, projectId, validBody(req, bulkSchema).people) };
}));
const mediaParams = characterParams.extend({ assetId: uuid });
musicVideoRouter.delete('/:projectId/characters/:characterId/media/:assetId', validate({ params: mediaParams }), send(async (req, res) => {
  const { workspaceId, projectId, characterId, assetId } = p(res, mediaParams);
  return { project: await director.removeCharacterMedia(requireAuth(req), workspaceId, projectId, characterId, assetId) };
}));
/* No real photo: create the character's look (portrait + full body) from the description, then the casting sheet. */
// lookLike: optional "looks a bit like…" (famous people are turned into general traits, never copied).
const lookBody = z.strictObject({ dryRun: z.boolean().default(false), lookLike: z.string().trim().max(300).optional() });
musicVideoRouter.post('/:projectId/characters/:characterId/create-look', validate({ params: characterParams, body: lookBody }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return characterLook.createCharacterLook(requireAuth(req), workspaceId, projectId, characterId, validBody(req, lookBody), req.ip ?? null);
}));
/*
 * Venues & props (sets.ts, the VENUES stage): the places and objects of the video.
 *   POST   /:projectId/sets                     { kind, name, description }  add one
 *   PUT    /:projectId/sets/:setId              { name?, description?, photoAssetId?, approved? }
 *   DELETE /:projectId/sets/:setId
 *   POST   /:projectId/sets/:setId/picture      { dryRun }  make its picture from the description
 *   POST   /:projectId/sets/from-scripts        a venue for every place in the scripts, every scene in its venue (free)
 *   PUT    /:projectId/sets/:setId/scenes       { sceneIds }  exactly these scenes are shot at the venue
 */
const setParams = projectParams.extend({ setId: uuid });
const setName = z.string().trim().min(2, 'Give it a name (at least 2 characters).').max(80).regex(/^[^@\n]+$/, 'A name cannot contain @ or line breaks.');
const createSetBody = z.strictObject({ kind: z.enum(['VENUE', 'PROP']), name: setName, description: z.string().trim().max(1200).default('') });
const updateSetBody = z.strictObject({ name: setName.optional(), description: z.string().trim().max(1200).optional(), photoAssetId: uuid.nullable().optional(), approved: z.boolean().optional() });
musicVideoRouter.post('/:projectId/sets', validate({ params: projectParams, body: createSetBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await sets.createSet(requireAuth(req), workspaceId, projectId, validBody(req, createSetBody)) };
}));
musicVideoRouter.put('/:projectId/sets/:setId', validate({ params: setParams, body: updateSetBody }), send(async (req, res) => {
  const { workspaceId, projectId, setId } = p(res, setParams);
  return { project: await sets.updateSet(requireAuth(req), workspaceId, projectId, setId, validBody(req, updateSetBody)) };
}));
musicVideoRouter.delete('/:projectId/sets/:setId', validate({ params: setParams }), send(async (req, res) => {
  const { workspaceId, projectId, setId } = p(res, setParams);
  return { project: await sets.deleteSet(requireAuth(req), workspaceId, projectId, setId) };
}));
musicVideoRouter.post('/:projectId/sets/from-scripts', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return venuesFromScripts(requireAuth(req), workspaceId, projectId);
}));
const venueScenesBody = z.strictObject({ sceneIds: z.array(uuid).max(200) });
musicVideoRouter.put('/:projectId/sets/:setId/scenes', validate({ params: setParams, body: venueScenesBody }), send(async (req, res) => {
  const { workspaceId, projectId, setId } = p(res, setParams);
  return { project: await setVenueScenes(requireAuth(req), workspaceId, projectId, setId, validBody(req, venueScenesBody).sceneIds) };
}));
const setPictureBody = z.strictObject({ dryRun: z.boolean().default(false) });
musicVideoRouter.post('/:projectId/sets/:setId/picture', validate({ params: setParams, body: setPictureBody }), send(async (req, res) => {
  const { workspaceId, projectId, setId } = p(res, setParams);
  return sets.generateSetPicture(requireAuth(req), workspaceId, projectId, setId, validBody(req, setPictureBody));
}));
/* Costume ideas from the stylist (free): { brief? } ("all white", "epic", the costume to improve) → four looks to pick from. */
const costumeIdeasBody = z.strictObject({ brief: z.string().trim().max(800).optional() });
musicVideoRouter.post('/:projectId/characters/:characterId/costume-ideas', validate({ params: characterParams, body: costumeIdeasBody }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return characterLook.costumeIdeas(requireAuth(req), workspaceId, projectId, characterId, validBody(req, costumeIdeasBody));
}));
musicVideoRouter.post('/:projectId/characters/:characterId/consent', validate({ params: characterParams }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return { project: await director.consentCharacter(requireAuth(req), workspaceId, projectId, characterId, req.ip ?? null) };
}));
const meSchema = z.strictObject({ on: z.boolean() });
musicVideoRouter.put('/:projectId/characters/:characterId/me', validate({ params: characterParams, body: meSchema }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return { project: await director.setCharacterMe(requireAuth(req), workspaceId, projectId, characterId, validBody(req, meSchema).on, req.ip ?? null) };
}));
const optionsSchema = z.strictObject({ creativeMode: z.boolean().optional(), cameraEnergy: z.enum(['natural', 'bold', 'wild']).optional(), visualStyle: z.enum(VISUAL_STYLE_IDS).optional(), subtitles: z.boolean().optional(), lyricStyle: z.enum(LYRIC_STYLES).optional(), foley: z.boolean().optional(), autoApprove: z.boolean().optional() });
musicVideoRouter.put('/:projectId/options', validate({ params: projectParams, body: optionsSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.setOptions(requireAuth(req), workspaceId, projectId, validBody(req, optionsSchema)) };
}));
musicVideoRouter.post('/:projectId/characters/:characterId/cast', validate({ params: characterParams }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return { project: await director.castOne(requireAuth(req), workspaceId, projectId, characterId) };
}));
musicVideoRouter.post('/:projectId/characters/:characterId/approve', validate({ params: characterParams }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return { project: await director.approveCharacter(requireAuth(req), workspaceId, projectId, characterId) };
}));

musicVideoRouter.post('/:projectId/scenes', validate({ params: projectParams, body: newSceneSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.addScene(requireAuth(req), workspaceId, projectId, validBody(req, newSceneSchema)) };
}));
// Performance capture (musicvideo/capture.ts): the singer records their singing on an emailed link.
const captureParams = projectParams.extend({ captureId: uuid });
musicVideoRouter.get('/:projectId/captures', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { captures: await capture.listCaptures(requireAuth(req), workspaceId, projectId) };
}));
// The song a capture link plays: checked before sending (light MP3 copy, made or uploaded).
musicVideoRouter.get('/:projectId/captures/song', validate({ params: projectParams, query: capture.songCheckSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const { kind } = capture.songCheckSchema.parse(req.query);
  return { check: await capture.captureSongCheck(requireAuth(req), workspaceId, projectId, kind) };
}));
musicVideoRouter.post('/:projectId/captures/song/light', validate({ params: projectParams, body: capture.lightUploadSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return await capture.lightUploadUrl(requireAuth(req), workspaceId, projectId, validBody(req, capture.lightUploadSchema));
}));
musicVideoRouter.post('/:projectId/captures/song/light/generate', validate({ params: projectParams, body: capture.lightGenerateSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, capture.lightGenerateSchema);
  return { check: await capture.lightGenerate(requireAuth(req), workspaceId, projectId, body, body.kind) };
}));
musicVideoRouter.post('/:projectId/captures/song/light/done', validate({ params: projectParams, body: capture.lightDoneSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return await capture.lightUploadDone(requireAuth(req), workspaceId, projectId, validBody(req, capture.lightDoneSchema));
}));
musicVideoRouter.post('/:projectId/characters/:characterId/capture', validate({ params: characterParams, body: capture.startSchema }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return { captures: await capture.startCapture(requireAuth(req), workspaceId, projectId, characterId, validBody(req, capture.startSchema)) };
}));
musicVideoRouter.post('/:projectId/captures/:captureId/resend', validate({ params: captureParams }), send(async (req, res) => {
  const { workspaceId, projectId, captureId } = p(res, captureParams);
  return { captures: await capture.resendCapture(requireAuth(req), workspaceId, projectId, captureId) };
}));
musicVideoRouter.delete('/:projectId/captures/:captureId', validate({ params: captureParams }), send(async (req, res) => {
  const { workspaceId, projectId, captureId } = p(res, captureParams);
  return { captures: await capture.cancelCapture(requireAuth(req), workspaceId, projectId, captureId) };
}));
// The creator's own say on a capture (approve / unapprove, over the director's), and sending one part back.
musicVideoRouter.post('/:projectId/captures/:captureId/decide', validate({ params: captureParams, body: capture.decideSchema }), send(async (req, res) => {
  const { workspaceId, projectId, captureId } = p(res, captureParams);
  return { captures: await capture.decideCapture(requireAuth(req), workspaceId, projectId, captureId, validBody(req, capture.decideSchema)) };
}));
const partParams = captureParams.extend({ index: z.coerce.number().int().min(0).max(200) });
musicVideoRouter.post('/:projectId/captures/:captureId/parts/:index/retake', validate({ params: partParams, body: capture.retakeSchema }), send(async (req, res) => {
  const { workspaceId, projectId, captureId, index } = p(res, partParams);
  return { captures: await capture.retakePart(requireAuth(req), workspaceId, projectId, captureId, index, validBody(req, capture.retakeSchema)) };
}));
// A singer's lyric fix: apply it to the song's lyrics, or dismiss it.
const fixParams = captureParams.extend({ fixId: uuid });
musicVideoRouter.post('/:projectId/captures/:captureId/fixes/:fixId', validate({ params: fixParams, body: capture.fixDecisionSchema }), send(async (req, res) => {
  const { workspaceId, projectId, captureId, fixId } = p(res, fixParams);
  return { captures: await capture.decideLyricFix(requireAuth(req), workspaceId, projectId, captureId, fixId, validBody(req, capture.fixDecisionSchema).action) };
}));

// Release forms (musicvideo/release.ts): optional signed permission from a cast member, saved as a signed PDF.
const releaseParams = projectParams.extend({ releaseId: uuid });
musicVideoRouter.get('/:projectId/releases', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { releases: await release.listReleases(requireAuth(req), workspaceId, projectId) };
}));
musicVideoRouter.post('/:projectId/characters/:characterId/release', validate({ params: characterParams, body: release.releaseStartSchema }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return { releases: await release.startRelease(requireAuth(req), workspaceId, projectId, characterId, validBody(req, release.releaseStartSchema)) };
}));
musicVideoRouter.post('/:projectId/releases/:releaseId/email', validate({ params: releaseParams, body: release.releaseEmailSchema }), send(async (req, res) => {
  const { workspaceId, projectId, releaseId } = p(res, releaseParams);
  return { releases: await release.emailRelease(requireAuth(req), workspaceId, projectId, releaseId, validBody(req, release.releaseEmailSchema).email) };
}));
musicVideoRouter.post('/:projectId/releases/:releaseId/renew', validate({ params: releaseParams }), send(async (req, res) => {
  const { workspaceId, projectId, releaseId } = p(res, releaseParams);
  return { releases: await release.renewRelease(requireAuth(req), workspaceId, projectId, releaseId) };
}));
musicVideoRouter.get('/:projectId/releases/:releaseId/download', validate({ params: releaseParams }), send(async (req, res) => {
  const { workspaceId, projectId, releaseId } = p(res, releaseParams);
  return release.releaseDownload(requireAuth(req), workspaceId, projectId, releaseId);
}));
musicVideoRouter.delete('/:projectId/releases/:releaseId', validate({ params: releaseParams }), send(async (req, res) => {
  const { workspaceId, projectId, releaseId } = p(res, releaseParams);
  return { releases: await release.cancelRelease(requireAuth(req), workspaceId, projectId, releaseId) };
}));

// Face photo links (musicvideo/identityCapture.ts): a cast member takes guided face photos that become their identity references.
const identityParams = projectParams.extend({ identityId: uuid });
musicVideoRouter.get('/:projectId/identity-captures', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { identities: await identityCapture.listIdentityCaptures(requireAuth(req), workspaceId, projectId) };
}));
musicVideoRouter.post('/:projectId/characters/:characterId/identity-capture', validate({ params: characterParams, body: identityCapture.identityStartSchema }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return { identities: await identityCapture.startIdentityCapture(requireAuth(req), workspaceId, projectId, characterId, validBody(req, identityCapture.identityStartSchema)) };
}));
musicVideoRouter.post('/:projectId/identity-captures/:identityId/resend', validate({ params: identityParams }), send(async (req, res) => {
  const { workspaceId, projectId, identityId } = p(res, identityParams);
  return { identities: await identityCapture.resendIdentityCapture(requireAuth(req), workspaceId, projectId, identityId) };
}));
musicVideoRouter.post('/:projectId/identity-captures/:identityId/email', validate({ params: identityParams, body: identityCapture.identityEmailSchema }), send(async (req, res) => {
  const { workspaceId, projectId, identityId } = p(res, identityParams);
  return { identities: await identityCapture.emailIdentityCapture(requireAuth(req), workspaceId, projectId, identityId, validBody(req, identityCapture.identityEmailSchema).email) };
}));
musicVideoRouter.post('/:projectId/identity-captures/:identityId/decide', validate({ params: identityParams, body: identityCapture.identityDecideSchema }), send(async (req, res) => {
  const { workspaceId, projectId, identityId } = p(res, identityParams);
  return { identities: await identityCapture.decideIdentityCapture(requireAuth(req), workspaceId, projectId, identityId, validBody(req, identityCapture.identityDecideSchema).action) };
}));
musicVideoRouter.delete('/:projectId/identity-captures/:identityId', validate({ params: identityParams }), send(async (req, res) => {
  const { workspaceId, projectId, identityId } = p(res, identityParams);
  return { identities: await identityCapture.cancelIdentityCapture(requireAuth(req), workspaceId, projectId, identityId) };
}));

// Artist upload link (musicvideo/intake.ts): the public link the artist fills in once.
musicVideoRouter.get('/:projectId/intake', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { intake: await intake.getIntake(requireAuth(req), workspaceId, projectId) };
}));
musicVideoRouter.put('/:projectId/intake', validate({ params: projectParams, body: intake.intakeSettingsSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { intake: await intake.saveIntake(requireAuth(req), workspaceId, projectId, validBody(req, intake.intakeSettingsSchema)) };
}));
musicVideoRouter.post('/:projectId/intake/reopen', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { intake: await intake.reopenIntake(requireAuth(req), workspaceId, projectId) };
}));
musicVideoRouter.delete('/:projectId/intake', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { intake: await intake.deleteIntake(requireAuth(req), workspaceId, projectId) };
}));
const intakeUseSchema = z.strictObject({ song: z.boolean(), photos: z.boolean() });
musicVideoRouter.post('/:projectId/intake/use', validate({ params: projectParams, body: intakeUseSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await intake.useIntake(requireAuth(req), workspaceId, projectId, validBody(req, intakeUseSchema)) };
}));

// Text cards: a blank screen (colour / gradient / vignette) with styled text, as a scene. Free.
musicVideoRouter.post('/:projectId/scenes/text-card', validate({ params: projectParams, body: textCard.newTextCardSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await textCard.addTextCard(requireAuth(req), workspaceId, projectId, validBody(req, textCard.newTextCardSchema)) };
}));
musicVideoRouter.put('/:projectId/scenes/:sceneId/card-background', validate({ params: sceneParams, body: textCard.cardBackgroundSchema }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await textCard.setCardBackground(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, textCard.cardBackgroundSchema)) };
}));
musicVideoRouter.put('/:projectId/scenes/order', validate({ params: projectParams, body: orderSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.reorderScenes(requireAuth(req), workspaceId, projectId, validBody(req, orderSchema).order) };
}));
musicVideoRouter.post('/:projectId/scenes/approve-all', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return director.approveAllScenes(requireAuth(req), workspaceId, projectId);
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/unapprove', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await director.unapproveScene(requireAuth(req), workspaceId, projectId, sceneId) };
}));
musicVideoRouter.patch('/:projectId/scenes/:sceneId', validate({ params: sceneParams, body: sceneSchema }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await director.updateScene(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, sceneSchema)) };
}));
/* "Fix it": rewrite a scene the content checker refused (or may refuse), changing only the triggers. */
musicVideoRouter.post('/:projectId/scenes/:sceneId/content-fix', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return director.fixContent(requireAuth(req), workspaceId, projectId, sceneId);
}));

/*
 * Before filming: the director checks the scene for what would make the engine film something else (free).
 *   POST /:projectId/scenes/:sceneId/preflight         → { risk, issues[{ problem, why, fix }], description, prompt }
 *   POST /:projectId/scenes/:sceneId/preflight/apply   { description, prompt } the fixed text onto the scene
 *   POST /:projectId/scenes/:sceneId/preflight/keep    film these exact words (the artist's call)
 *   POST /:projectId/scenes/:sceneId/preflight/restore the artist's words before the director corrected them
 *   POST /:projectId/scripts/check                     every script still to be filmed: read, corrected, split (background)
 *   POST /:projectId/scenes/:sceneId/continue-from     { sourceSceneId } continue that scene's performance
 */
musicVideoRouter.post('/:projectId/scenes/:sceneId/preflight', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return preflight.preflightScene(requireAuth(req), workspaceId, projectId, sceneId);
}));
const preflightApplyBody = z.strictObject({ description: text(1000).min(3), prompt: text(2000).min(3) });
musicVideoRouter.post('/:projectId/scenes/:sceneId/preflight/apply', validate({ params: sceneParams, body: preflightApplyBody }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await preflight.applyPreflight(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, preflightApplyBody)) };
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/preflight/keep', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await preflight.filmAsWritten(requireAuth(req), workspaceId, projectId, sceneId) };
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/preflight/restore', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await preflight.restoreScript(requireAuth(req), workspaceId, projectId, sceneId) };
}));
const scriptsCheckBody = z.strictObject({ sceneId: uuid.optional() });
musicVideoRouter.post('/:projectId/scripts/check', validate({ params: projectParams, body: scriptsCheckBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.checkScripts(requireAuth(req), workspaceId, projectId, validBody(req, scriptsCheckBody).sceneId) };
}));
const continueBody = z.strictObject({ sourceSceneId: uuid });
musicVideoRouter.post('/:projectId/scenes/:sceneId/continue-from', validate({ params: sceneParams, body: continueBody }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await preflight.continueFrom(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, continueBody).sourceSceneId) };
}));

/* "Write it for me": on-screen text options for a scene, in a template's style. */
const textIdeasSchema = z.strictObject({ template: z.string().trim().min(1).max(40), brief: z.string().trim().max(400).optional() });
musicVideoRouter.post('/:projectId/scenes/:sceneId/texts/suggest', validate({ params: sceneParams, body: textIdeasSchema }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return director.suggestTexts(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, textIdeasSchema));
}));

musicVideoRouter.delete('/:projectId/scenes/:sceneId', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await director.deleteScene(requireAuth(req), workspaceId, projectId, sceneId) };
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/expand', validate({ params: sceneParams, body: expandSchema }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return director.expand(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, expandSchema).notes);
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/approve', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await director.approveScene(requireAuth(req), workspaceId, projectId, sceneId) };
}));

musicVideoRouter.post('/:projectId/messages', validate({ params: projectParams, body: messageSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.sendMessage(requireAuth(req), workspaceId, projectId, validBody(req, messageSchema).message) };
}));
musicVideoRouter.post('/:projectId/messages/apply-all', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.applyAllProposals(requireAuth(req), workspaceId, projectId) };
}));
musicVideoRouter.post('/:projectId/messages/:messageId/proposals/:proposalId/apply', validate({ params: proposalParams }), send(async (req, res) => {
  const { workspaceId, projectId, messageId, proposalId } = p(res, proposalParams);
  return { project: await director.applyProposal(requireAuth(req), workspaceId, projectId, messageId, proposalId) };
}));
musicVideoRouter.post('/:projectId/messages/:messageId/titles/apply', validate({ params: messageTitlesParams }), send(async (req, res) => {
  const { workspaceId, projectId, messageId } = p(res, messageTitlesParams);
  return { project: await director.applyTitles(requireAuth(req), workspaceId, projectId, messageId) };
}));
musicVideoRouter.put('/:projectId/titles', validate({ params: projectParams, body: titlesSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.setTitles(requireAuth(req), workspaceId, projectId, validBody(req, titlesSchema)) };
}));
musicVideoRouter.put('/:projectId/direction', validate({ params: projectParams, body: directionBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.setDirection(requireAuth(req), workspaceId, projectId, validBody(req, directionBody)) };
}));
musicVideoRouter.post('/:projectId/scenes/lock-to-song', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.lockScenesToSong(requireAuth(req), workspaceId, projectId) };
}));
musicVideoRouter.post('/:projectId/storyboard', validate({ params: projectParams, body: storyboardSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  // Answers at once; the scenes are written in the background (progress + a notice when done).
  return { project: await director.startStoryboard(requireAuth(req), workspaceId, projectId, validBody(req, storyboardSchema).sceneCount) };
}));

/* "Regenerate scripts": rewrites copied scripts (free) or every script, in place, in the background. */
musicVideoRouter.post('/:projectId/scripts/regenerate', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.startScriptRegeneration(requireAuth(req), workspaceId, projectId) };
}));

musicVideoRouter.post('/:projectId/stages/:stage/approve', validate({ params: stageParams }), send(async (req, res) => {
  const { workspaceId, projectId, stage } = p(res, stageParams);
  return { project: await director.approveStage(requireAuth(req), workspaceId, projectId, stage) };
}));
musicVideoRouter.post('/:projectId/stages/:stage/open', validate({ params: stageParams }), send(async (req, res) => {
  const { workspaceId, projectId, stage } = p(res, stageParams);
  return { project: await director.openStage(requireAuth(req), workspaceId, projectId, stage) };
}));
musicVideoRouter.post('/:projectId/stages/:stage/reopen', validate({ params: stageParams }), send(async (req, res) => {
  const { workspaceId, projectId, stage } = p(res, stageParams);
  return { project: await director.reopenStage(requireAuth(req), workspaceId, projectId, stage) };
}));

musicVideoRouter.post('/:projectId/scenes/:sceneId/shoot', validate({ params: sceneParams, body: shootSchema }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  const body = validBody(req, shootSchema);
  return director.shoot(requireAuth(req), workspaceId, projectId, sceneId, body.takes, body.dryRun);
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/approve-shot', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await director.approveShot(requireAuth(req), workspaceId, projectId, sceneId) };
}));
musicVideoRouter.post('/:projectId/auto', validate({ params: projectParams, body: autoSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return director.autoShoot(requireAuth(req), workspaceId, projectId, validBody(req, autoSchema).dryRun);
}));
/* Auto Director: song + cast in, the finished video out (godMode.ts). */
musicVideoRouter.get('/:projectId/god', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return god.startGodMode(requireAuth(req), workspaceId, projectId, true);
}));
musicVideoRouter.post('/:projectId/god', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return god.startGodMode(requireAuth(req), workspaceId, projectId, false);
}));
musicVideoRouter.post('/:projectId/god/stop', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return god.stopGodMode(requireAuth(req), workspaceId, projectId);
}));
musicVideoRouter.post('/:projectId/master', validate({ params: projectParams, body: masterSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, masterSchema);
  return director.master(requireAuth(req), workspaceId, projectId, body.finish, body.dryRun, body.ignoreFlops);
}));
musicVideoRouter.post('/:projectId/master/ai', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return director.aiMasterProject(requireAuth(req), workspaceId, projectId);
}));
/** keep = stop the cut and publish what's done so far as a playable preview. */
const stopMasterSchema = z.strictObject({ keep: z.boolean().default(true) }).optional();
musicVideoRouter.post('/:projectId/master/stop', validate({ params: projectParams, body: stopMasterSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.stopMaster(requireAuth(req), workspaceId, projectId, validBody(req, stopMasterSchema)?.keep ?? true) };
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/unlock-shot', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await director.unlockShot(requireAuth(req), workspaceId, projectId, sceneId) };
}));
const mixRangeSchema = z.strictObject({
  start: z.number().min(0).max(1200),
  end: z.number().min(0).max(1200),
  op: z.enum(['cut', 'mute', 'gain', 'fadein', 'fadeout']),
  gainDb: z.number().min(-24).max(12).optional(),
});
const gainSchema = z.strictObject({ gainDb: z.number().min(-24).max(12) });
const layersSchema = z.strictObject({
  layers: z
    .array(
      z.strictObject({
        id: z.string().trim().min(1).max(64),
        assetId: z.uuid(),
        at: z.number().min(0).max(1200),
        gainDb: z.number().min(-60).max(12),
        trimStart: z.number().min(0).max(1200),
        trimEnd: z.number().min(0).max(1200),
        fadeIn: z.number().min(0).max(30),
        fadeOut: z.number().min(0).max(30),
        // The imported track the event sits on (none = the overlay lane).
        track: z.string().trim().min(1).max(64).optional(),
        muted: z.boolean().optional(),
      }),
    )
    .max(60),
});
const mixerSchema = z.strictObject({
  tracks: z.array(trackSchema).max(16),
  layers: layersSchema.shape.layers,
  musicFx: fxSchema.optional(),
  overlayFx: fxSchema.optional(),
});
const analysisQuery = z.strictObject({ which: z.enum(['mix', 'original']).default('mix') });
musicVideoRouter.get('/:projectId/audio/analysis', validate({ params: projectParams, query: analysisQuery }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return director.audioAnalysis(requireAuth(req), workspaceId, projectId, validQuery(res, analysisQuery).which);
}));
musicVideoRouter.put('/:projectId/audio/gain', validate({ params: projectParams, body: gainSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.setTrackGain(requireAuth(req), workspaceId, projectId, validBody(req, gainSchema).gainDb) };
}));
const clipsSchema = z.strictObject({
  clips: z
    .array(
      z
        .strictObject({
          id: z.string().trim().min(1).max(64),
          src: z.number().min(0).max(1200),
          len: z.number().min(0.02).max(1200),
          at: z.number().min(0).max(1800),
          gainDb: z.number().min(-60).max(12),
          fadeIn: z.number().min(0).max(600),
          fadeOut: z.number().min(0).max(600),
          muted: z.boolean().optional(),
        })
        .refine((clip) => clip.fadeIn + clip.fadeOut <= clip.len + 0.001, { error: 'Fades can not be longer than the event' }),
    )
    .min(1)
    .max(400),
  /** Whole-track level of the song (the gain knob). */
  gainDb: z.number().min(-24).max(12).optional(),
  /** Imported audio tracks + their events. */
  tracks: z.array(trackSchema).max(16).optional(),
  layers: z
    .array(
      z.strictObject({
        id: z.string().trim().min(1).max(64),
        assetId: z.uuid(),
        at: z.number().min(0).max(1800),
        gainDb: z.number().min(-60).max(12),
        trimStart: z.number().min(0).max(1800),
        trimEnd: z.number().min(0).max(1800),
        fadeIn: z.number().min(0).max(600),
        fadeOut: z.number().min(0).max(600),
        track: z.string().trim().min(1).max(64).optional(),
        muted: z.boolean().optional(),
      }),
    )
    .max(200)
    .optional(),
});
musicVideoRouter.put('/:projectId/audio/clips', validate({ params: projectParams, body: clipsSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, clipsSchema);
  return { project: await director.saveClips(requireAuth(req), workspaceId, projectId, body.clips, { gainDb: body.gainDb, layers: body.layers, tracks: body.tracks }) };
}));
const sourceQuery = z.strictObject({ assetId: z.uuid().optional() });
musicVideoRouter.get('/:projectId/audio/source', validate({ params: projectParams, query: sourceQuery }), async (req: Request, res: Response) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const source = await director.songSource(requireAuth(req), workspaceId, projectId, validQuery(res, sourceQuery).assetId);
  res.setHeader('Content-Type', source.contentType);
  if (source.size !== undefined) res.setHeader('Content-Length', String(source.size));
  res.setHeader('Cache-Control', 'private, max-age=3600');
  await pipeline(source.body, res);
});
/* Cold open: a short narrated film VeloBot directs to play before the song (prologue.ts). */
const prologuePlanBody = z.strictObject({ idea: z.string().trim().max(4000).optional(), seconds: z.number().min(10).max(45).default(20) });
const prologueSaveBody = z.strictObject({ plan: prologue.planSchema.optional(), enabled: z.boolean().optional() });
const prologueFilmBody = z.strictObject({
  dryRun: z.boolean().default(false),
  refilm: z.array(z.string().trim().min(1).max(40)).max(8).default([]),
  /** Just these shots (tried one by one before the mix); empty = everything, then the mix. */
  only: z.array(z.string().trim().min(1).max(40)).max(8).default([]),
  /** With `only`: just record their lines (hear them before filming). */
  voiceOnly: z.boolean().default(false),
});
musicVideoRouter.get('/:projectId/prologue', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return prologue.prologueView(requireAuth(req), workspaceId, projectId);
}));
musicVideoRouter.post('/:projectId/prologue/plan', validate({ params: projectParams, body: prologuePlanBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, prologuePlanBody);
  return prologue.planPrologue(requireAuth(req), workspaceId, projectId, { idea: body.idea, seconds: body.seconds });
}));
musicVideoRouter.put('/:projectId/prologue', validate({ params: projectParams, body: prologueSaveBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, prologueSaveBody);
  return prologue.savePrologue(requireAuth(req), workspaceId, projectId, { plan: body.plan, enabled: body.enabled });
}));
/** Deletes the cold open (filmOnly: keeps the plan, drops every clip, line and the film). */
const prologueDeleteBody = z.strictObject({ filmOnly: z.boolean().default(false) });
musicVideoRouter.post('/:projectId/prologue/delete', validate({ params: projectParams, body: prologueDeleteBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return prologue.deletePrologue(requireAuth(req), workspaceId, projectId, validBody(req, prologueDeleteBody).filmOnly);
}));
const prologueControlBody = z.strictObject({ action: z.enum(['pause', 'stop']) });
musicVideoRouter.post('/:projectId/prologue/control', validate({ params: projectParams, body: prologueControlBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return prologue.controlPrologue(requireAuth(req), workspaceId, projectId, validBody(req, prologueControlBody).action);
}));
musicVideoRouter.post('/:projectId/prologue/film', validate({ params: projectParams, body: prologueFilmBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, prologueFilmBody);
  return prologue.filmPrologue(requireAuth(req), workspaceId, projectId, body.dryRun, body.refilm, { only: body.only, voiceOnly: body.voiceOnly });
}));

/* Remix studio: a music video clip → a new short clip of its main character (remix.ts). */
const remixSchema = z.strictObject({
  mode: z.enum(['NEW', 'REFINE']),
  script: z.string().trim().min(20).max(4000),
  sourceAssetId: z.uuid(),
  audioAssetId: z.uuid().nullable().optional(),
  windowStart: z.number().min(0).max(1200),
  windowLength: z.number().min(remix.WINDOW_MIN).max(remix.WINDOW_MAX),
  artistName: z.string().trim().min(1).max(80),
  genre: z.string().trim().max(60).optional(),
  shootNow: z.boolean().optional(),
  consent: z.boolean(),
});
const remixEstimateQuery = z.strictObject({
  mode: z.enum(['NEW', 'REFINE']),
  windowLength: z.coerce.number().min(remix.WINDOW_MIN).max(remix.WINDOW_MAX),
  songSeconds: z.coerce.number().min(0).max(3600),
  shootNow: z.enum(['true', 'false']).default('false'),
});
musicVideoRouter.get('/:projectId/remix', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return remix.remixView(requireAuth(req), workspaceId, projectId);
}));
musicVideoRouter.get('/:projectId/remix/estimate', validate({ params: projectParams, query: remixEstimateQuery }), send(async (_req, res) => {
  const query = validQuery(res, remixEstimateQuery);
  return remix.remixEstimate({ mode: query.mode, windowLength: query.windowLength, songSeconds: query.songSeconds, shootNow: query.shootNow === 'true' });
}));
musicVideoRouter.post('/:projectId/remix', validate({ params: projectParams, body: remixSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return remix.startRemix(requireAuth(req), workspaceId, projectId, validBody(req, remixSchema), req.ip ?? null);
}));
musicVideoRouter.put('/:projectId/audio/mixer', validate({ params: projectParams, body: mixerSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, mixerSchema);
  return { project: await director.saveMixer(requireAuth(req), workspaceId, projectId, { tracks: body.tracks, layers: body.layers, musicFx: body.musicFx, overlayFx: body.overlayFx }) };
}));
musicVideoRouter.put('/:projectId/audio/layers', validate({ params: projectParams, body: layersSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.saveLayers(requireAuth(req), workspaceId, projectId, validBody(req, layersSchema).layers) };
}));
/** Batch sizes in order ([2, 4] = first 2 scenes, then 4 at a time); pauseBetween = stop for review after each batch. */
const sequenceSchema = z.strictObject({ sizes: z.array(z.number().int().min(1).max(8)).min(1).max(12).optional(), pauseBetween: z.boolean().optional() }).optional();
musicVideoRouter.post('/:projectId/sequence/start', validate({ params: projectParams, body: sequenceSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.startSequence(requireAuth(req), workspaceId, projectId, validBody(req, sequenceSchema) ?? {}) };
}));
/** now = also cancel the shot(s) being filmed (default: let them finish, start nothing else). */
const stopSchema = z.strictObject({ now: z.boolean().optional() }).optional();
musicVideoRouter.post('/:projectId/sequence/stop', validate({ params: projectParams, body: stopSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.stopSequence(requireAuth(req), workspaceId, projectId, validBody(req, stopSchema)?.now ?? false) };
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/review', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await director.reviewScene(requireAuth(req), workspaceId, projectId, sceneId) };
}));
const takeReviewParams = projectParams.extend({ takeId: uuid });
musicVideoRouter.post('/:projectId/takes/:takeId/review/dismiss', validate({ params: takeReviewParams }), send(async (req, res) => {
  const { workspaceId, projectId, takeId } = p(res, takeReviewParams);
  return { project: await director.dismissSceneReview(requireAuth(req), workspaceId, projectId, takeId) };
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/stop', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await director.stopScene(requireAuth(req), workspaceId, projectId, sceneId) };
}));
musicVideoRouter.post('/:projectId/audio/range', validate({ params: projectParams, body: mixRangeSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.editMixRange(requireAuth(req), workspaceId, projectId, validBody(req, mixRangeSchema)) };
}));
musicVideoRouter.post('/:projectId/polish', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await director.polish(requireAuth(req), workspaceId, projectId) };
}));

/* Character photo shoots: stills of a cast member in a scripted scene (any stage after casting). */
const photoParams = projectParams.extend({ photoId: uuid });
const shootPhotosSchema = z.strictObject({
  sceneId: uuid.optional(),
  brief: text(2000).optional(),
  count: z.number().int().min(1).max(4).default(2),
  aspect: ASPECT.optional(),
  dryRun: z.boolean().default(false),
});
musicVideoRouter.get('/:projectId/photos', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { items: await photos.listPhotos(requireAuth(req), workspaceId, projectId) };
}));
musicVideoRouter.post('/:projectId/characters/:characterId/photos', validate({ params: characterParams, body: shootPhotosSchema }), send(async (req, res) => {
  const { workspaceId, projectId, characterId } = p(res, characterParams);
  return photos.shootPhotos(requireAuth(req), workspaceId, projectId, characterId, validBody(req, shootPhotosSchema));
}));
musicVideoRouter.delete('/:projectId/photos/:photoId', validate({ params: photoParams }), send(async (req, res) => {
  const { workspaceId, projectId, photoId } = p(res, photoParams);
  return { project: await photos.deletePhoto(requireAuth(req), workspaceId, projectId, photoId) };
}));
const firstFrameSchema = z.strictObject({ sceneId: uuid });
musicVideoRouter.post('/:projectId/photos/:photoId/first-frame', validate({ params: photoParams, body: firstFrameSchema }), send(async (req, res) => {
  const { workspaceId, projectId, photoId } = p(res, photoParams);
  return { project: await photos.useAsFirstFrame(requireAuth(req), workspaceId, projectId, photoId, validBody(req, firstFrameSchema).sceneId) };
}));

/*
 * Quick mix & master (1–3 consecutive scenes → a named, mastered teaser):
 *   POST /:projectId/clips/preview          { sceneIds } price, length, suggested name, review warnings (free)
 *   POST /:projectId/clips                  { sceneIds, name } start (token-gated)
 *   GET  /:projectId/clips                  this video's clips, newest first
 *   GET  /:projectId/clips/:clipId          one clip (progress while rendering)
 *   GET  /:projectId/clips/:clipId/download a short-lived link that saves under the clip's name
 */
const clipParams = projectParams.extend({ clipId: uuid });
const clipScenes = z.array(uuid).min(1, { error: 'Select at least one scene' }).max(quickClip.MAX_CLIP_SCENES, { error: `Select up to ${quickClip.MAX_CLIP_SCENES} scenes` });
const clipPreviewSchema = z.strictObject({ sceneIds: clipScenes });
const clipCreateSchema = z.strictObject({ sceneIds: clipScenes, name: text(100).min(2, { error: 'Give the clip a name' }) });
musicVideoRouter.post('/:projectId/clips/preview', validate({ params: projectParams, body: clipPreviewSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return quickClip.previewClip(requireAuth(req), workspaceId, projectId, validBody(req, clipPreviewSchema).sceneIds);
}));
musicVideoRouter.post('/:projectId/clips', validate({ params: projectParams, body: clipCreateSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return quickClip.createClip(requireAuth(req), workspaceId, projectId, validBody(req, clipCreateSchema));
}));
musicVideoRouter.get('/:projectId/clips', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return quickClip.listClips(requireAuth(req), workspaceId, projectId);
}));
musicVideoRouter.get('/:projectId/clips/:clipId', validate({ params: clipParams }), send(async (req, res) => {
  const { workspaceId, projectId, clipId } = p(res, clipParams);
  return quickClip.getClip(requireAuth(req), workspaceId, projectId, clipId);
}));
musicVideoRouter.get('/:projectId/clips/:clipId/download', validate({ params: clipParams }), send(async (req, res) => {
  const { workspaceId, projectId, clipId } = p(res, clipParams);
  return quickClip.clipDownload(requireAuth(req), workspaceId, projectId, clipId);
}));

/*
 * Export room (rangeExport.ts): any stretch between the start / end markers, with export settings:
 *   POST /:projectId/exports/preview         { from, to, stage } what's covered, price, name, warnings (free)
 *   POST /:projectId/exports                 { from, to, stage, name, settings } start (token-gated)
 *   POST /:projectId/clips/:clipId/cancel    stop it (nothing charged)
 * Progress, the list and the download are the clips routes above.
 */
musicVideoRouter.post('/:projectId/exports/preview', validate({ params: projectParams, body: rangeExport.exportPreviewSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return rangeExport.previewExport(requireAuth(req), workspaceId, projectId, validBody(req, rangeExport.exportPreviewSchema));
}));
musicVideoRouter.post('/:projectId/exports', validate({ params: projectParams, body: rangeExport.exportCreateSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return rangeExport.createExport(requireAuth(req), workspaceId, projectId, validBody(req, rangeExport.exportCreateSchema));
}));
musicVideoRouter.post('/:projectId/clips/:clipId/cancel', validate({ params: clipParams }), send(async (req, res) => {
  const { workspaceId, projectId, clipId } = p(res, clipParams);
  return rangeExport.cancelExport(requireAuth(req), workspaceId, projectId, clipId);
}));

/*
 * Auto transitions (autoTransitions.ts): cut the video to the music in one click, with an undo:
 *   POST /:projectId/auto-transitions        { stage, everyCut, snap, effects, camera } run (free)
 *   GET  /:projectId/auto-transitions        the last run's report
 *   POST /:projectId/auto-transitions/undo   put every scene back
 *   POST /:projectId/transitions/remove      { stage, sceneIds? } back to clean cuts (all, or the cuts named)
 */
const autoTransitionsSchema = z.strictObject({
  stage: z.enum(['STORYBOARD', 'SHOOT', 'MASTER']),
  everyCut: z.boolean().default(false),
  snap: z.boolean().default(true),
  effects: z.boolean().default(true),
  camera: z.boolean().default(true),
});
musicVideoRouter.post('/:projectId/auto-transitions', validate({ params: projectParams, body: autoTransitionsSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const result = await autoCut.runAutoTransitions(requireAuth(req), workspaceId, projectId, validBody(req, autoTransitionsSchema));
  return { ...result, project: await director.view(requireAuth(req), workspaceId, projectId) };
}));
musicVideoRouter.get('/:projectId/auto-transitions', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return autoCut.lastAutoTransitions(requireAuth(req), workspaceId, projectId);
}));
musicVideoRouter.post('/:projectId/auto-transitions/undo', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const result = await autoCut.undoAutoTransitions(requireAuth(req), workspaceId, projectId);
  return { ...result, project: await director.view(requireAuth(req), workspaceId, projectId) };
}));
const removeTransitionsSchema = z.strictObject({
  stage: z.enum(['STORYBOARD', 'SHOOT', 'MASTER']),
  sceneIds: z.array(uuid).max(500).optional(),
});
musicVideoRouter.post('/:projectId/transitions/remove', validate({ params: projectParams, body: removeTransitionsSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const result = await autoCut.removeTransitions(requireAuth(req), workspaceId, projectId, validBody(req, removeTransitionsSchema));
  return { ...result, project: await director.view(requireAuth(req), workspaceId, projectId) };
}));

/*
 * Scene tools:
 *   POST /:projectId/scenes/:sceneId/duplicate  { withVideo, afterSceneId? } copy (paste after another scene with afterSceneId)
 *   POST /:projectId/scenes/:sceneId/tweak      { instruction, lipSync, frameAt? } a new scene from a frame of this one's video
 */
/* Every generated video of the project (scene takes; optionally the master, quick clips, the cold-open film). Scenes stay. */
const deleteVideosSchema = z.strictObject({ master: z.boolean().default(false), clips: z.boolean().default(false), coldOpen: z.boolean().default(false) });
musicVideoRouter.post('/:projectId/videos/delete-all', validate({ params: projectParams, body: deleteVideosSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return sceneTools.deleteAllVideos(requireAuth(req), workspaceId, projectId, validBody(req, deleteVideosSchema));
}));
/** takeId: one of the scene's finished takes → a new scene made from a copy of that video ("use this video for a new scene"). */
const duplicateSchema = z.strictObject({ withVideo: z.boolean().default(true), afterSceneId: uuid.optional(), takeId: uuid.optional() });
musicVideoRouter.post('/:projectId/scenes/:sceneId/duplicate', validate({ params: sceneParams, body: duplicateSchema }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await sceneTools.duplicateScene(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, duplicateSchema)) };
}));
/*
 * One scene = one shot (shotSplit.ts):
 *   POST /:projectId/scenes/:sceneId/split          the director proposes one scene per shot (token-gated)
 *   POST /:projectId/scenes/:sceneId/split/apply    apply the proposal (free)
 *   POST /:projectId/scenes/:sceneId/split/keep     keep it as one shot (free)
 */
musicVideoRouter.post('/:projectId/scenes/:sceneId/split', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await sceneTools.proposeSplit(requireAuth(req), workspaceId, projectId, sceneId) };
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/split/apply', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await sceneTools.applySplit(requireAuth(req), workspaceId, projectId, sceneId) };
}));
musicVideoRouter.post('/:projectId/scenes/:sceneId/split/keep', validate({ params: sceneParams }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await sceneTools.keepOneShot(requireAuth(req), workspaceId, projectId, sceneId) };
}));
/* Fit to sync (fitSync.ts): lip-synced footage back on its words after scenes were trimmed or moved (one scene, or all). */
const fitSyncSchema = z.strictObject({ sceneId: uuid.optional(), fill: z.boolean().optional() });
musicVideoRouter.post('/:projectId/sync/fit', validate({ params: projectParams, body: fitSyncSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  const body = validBody(req, fitSyncSchema);
  return fitSync(requireAuth(req), workspaceId, projectId, body.sceneId ?? null, body.fill ?? false);
}));
/*
 * Recommended venues, looks and costumes on the scene cards (ideas.ts). Free; nothing is filmed.
 *   POST /:projectId/ideas                    { again? }  for every scene, in the background (again: also scenes that have some)
 *   POST /:projectId/ideas/use-top            the first pick of everything, on every scene not filmed yet
 *   POST /:projectId/scenes/:sceneId/ideas      { wish? }  for one scene ("rain, old money")
 *   POST /:projectId/scenes/:sceneId/ideas/use  { venue?, look?, costumes[], together }  the artist's picks onto the scene
 */
const boardIdeasBody = z.strictObject({ again: z.boolean().default(false) });
musicVideoRouter.post('/:projectId/ideas', validate({ params: projectParams, body: boardIdeasBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await ideas.boardIdeas(requireAuth(req), workspaceId, projectId, validBody(req, boardIdeasBody).again) };
}));
musicVideoRouter.post('/:projectId/ideas/use-top', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return ideas.useTopIdeas(requireAuth(req), workspaceId, projectId);
}));
const sceneIdeasBody = z.strictObject({ wish: text(400).optional() });
musicVideoRouter.post('/:projectId/scenes/:sceneId/ideas', validate({ params: sceneParams, body: sceneIdeasBody }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await ideas.sceneIdeas(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, sceneIdeasBody).wish || undefined) };
}));
const useIdeasBody = z.strictObject({ venue: uuid.optional(), look: uuid.optional(), costumes: z.array(uuid).max(24).default([]), together: z.boolean().default(false) });
musicVideoRouter.post('/:projectId/scenes/:sceneId/ideas/use', validate({ params: sceneParams, body: useIdeasBody }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return ideas.useIdeas(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, useIdeasBody));
}));
/* Close the gaps (covers.ts): scenes longer than their footage get unused footage next to them, or a new scene card. Free. */
musicVideoRouter.post('/:projectId/gaps/close', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return closeGaps(requireAuth(req), workspaceId, projectId);
}));
const tweakSchema = z.strictObject({
  instruction: text(600).min(4, { error: 'Describe what should change (an expression, a motion…)' }),
  lipSync: z.boolean().default(false),
  frameAt: z.number().min(0).max(60).optional(),
});
musicVideoRouter.post('/:projectId/scenes/:sceneId/tweak', validate({ params: sceneParams, body: tweakSchema }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return { project: await sceneTools.tweakScene(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, tweakSchema)) };
}));

/*
 * Project data (be/src/handover):
 *   GET  /:projectId/cleanup       dry run: what "Remove unused files" would free, by category
 *   POST /:projectId/cleanup       { categories } remove them (the plan is recomputed on the server)
 *   GET  /:projectId/handover      what the warning page explains (size, likeness, what is running…)
 *   POST /:projectId/handover      { kind, exchangeId, message, includeLikeness, confirmTitle, code? } send a copy / transfer
 *   POST /:projectId/duplicate     a copy for yourself, in this workspace
 */
const cleanupSchema = z.strictObject({ categories: z.array(z.enum(cleanup.CLEANUP_CATEGORIES)).min(1).max(cleanup.CLEANUP_CATEGORIES.length) });
musicVideoRouter.get('/:projectId/cleanup', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return cleanup.cleanupPlan(requireAuth(req), workspaceId, projectId);
}));
musicVideoRouter.post('/:projectId/cleanup', validate({ params: projectParams, body: cleanupSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return cleanup.runCleanup(requireAuth(req), workspaceId, projectId, validBody(req, cleanupSchema).categories);
}));
musicVideoRouter.get('/:projectId/handover', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return handover.handoverPreview(requireAuth(req), workspaceId, projectId);
}));
const handoverSchema = z.strictObject({
  kind: z.enum(['COPY', 'TRANSFER']),
  exchangeId: text(40).min(6, { error: 'Enter the recipient’s exchange ID' }),
  message: text(500).default(''),
  includeLikeness: z.boolean().default(false),
  confirmTitle: text(160),
  code: z.string().trim().regex(/^\d{6}$/, { error: 'Enter the 6-digit code from your authenticator app' }).optional(),
});
musicVideoRouter.post('/:projectId/handover', validate({ params: projectParams, body: handoverSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return handover.createOffer(requireAuth(req), workspaceId, projectId, validBody(req, handoverSchema));
}));
musicVideoRouter.post('/:projectId/duplicate', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return handover.duplicate(requireAuth(req), workspaceId, projectId);
}));

/*
 * Video models for this project (studio/videoModels.ts):
 *   GET /:projectId/models    each job's model (default / chosen), the switched-on options with banners for this project
 *   PUT /:projectId/models    { imageToVideo?, textToVideo?, referenceVideo? } (null = back to the default); refused when the team switched choice off
 */
const modelJob = z.string().trim().min(1).max(60).nullable().optional();
const modelPicksSchema = z.strictObject({ imageToVideo: modelJob, textToVideo: modelJob, referenceVideo: modelJob });
musicVideoRouter.get('/:projectId/models', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  await director.access(requireAuth(req), workspaceId, false);
  await director.load(workspaceId, projectId);
  return studioModels.projectModelChoice(projectId);
}));
musicVideoRouter.put('/:projectId/models', validate({ params: projectParams, body: modelPicksSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  await director.access(requireAuth(req), workspaceId, true);
  await director.load(workspaceId, projectId);
  const body = validBody(req, modelPicksSchema);
  try {
    return await studioModels.setProjectModelPicks(projectId, Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined)));
  } catch (error) {
    if (error instanceof studioModels.ModelChoiceError) throw error.status === 403 ? AppError.forbidden(error.message) : AppError.badRequest(error.message);
    throw error;
  }
}));

/*
 * "Fix this issue" (a flagged or outdated scene video): rewrite the plan against the review's
 * findings when needed, soften the delivery, film one new take that carries the lessons learned.
 *   POST /:projectId/scenes/:sceneId/fix   { dryRun } → { plan, estimate, project }
 */
const fixSchema = z.strictObject({ dryRun: z.boolean().default(false) });
musicVideoRouter.post('/:projectId/scenes/:sceneId/fix', validate({ params: sceneParams, body: fixSchema }), send(async (req, res) => {
  const { workspaceId, projectId, sceneId } = p(res, sceneParams);
  return director.fixScene(requireAuth(req), workspaceId, projectId, sceneId, validBody(req, fixSchema).dryRun);
}));

/*
 * Versions (musicvideo/versions.ts): the original and its copies in other looks, listed together.
 *   GET    /:projectId/versions   the original first, then every version (from any of them)
 *   POST   /:projectId/as-version { of, style } turn this fresh copy into a version of `of` in `style`
 */
musicVideoRouter.get('/:projectId/versions', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return versions.listVersions(requireAuth(req), workspaceId, projectId);
}));
const versionSchema = z.strictObject({ of: uuid, style: z.enum(VISUAL_STYLE_IDS) });
musicVideoRouter.post('/:projectId/as-version', validate({ params: projectParams, body: versionSchema }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return { project: await versions.makeVersion(requireAuth(req), workspaceId, projectId, validBody(req, versionSchema)) };
}));

/*
 * Lyrics video (optional stage; musicvideo/lyricVideo.ts):
 *   GET    /:projectId/lyric-video            plan, status, output, song, lyrics on the mix timeline, music analysis
 *   PUT    /:projectId/lyric-video            { plan } scenes, backgrounds, styles, transitions, look, cards → { status }
 *   POST   /:projectId/lyric-video/skip       { skip } skip the stage (or bring it back)
 *   POST   /:projectId/lyric-video/finalize   { assetId, start, durationSec, audioKbps?, details? } lay the song under the browser render (details embedded)
 *   POST   /:projectId/lyric-video/read       the director reads the song: emotions, key moments, words to emphasise (charged like a reply)
 *   DELETE /:projectId/lyric-video            remove the rendered video (the plan stays)
 */
musicVideoRouter.post('/:projectId/lyric-video/read', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return lyricVideo.readLyricVideoSong(requireAuth(req), workspaceId, projectId);
}));
musicVideoRouter.get('/:projectId/lyric-video', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return lyricVideo.lyricVideoView(requireAuth(req), workspaceId, projectId);
}));
const lyricPlanBody = z.strictObject({ plan: lyricVideo.lyricVideoPlanSchema });
musicVideoRouter.put('/:projectId/lyric-video', validate({ params: projectParams, body: lyricPlanBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return lyricVideo.saveLyricVideoPlan(requireAuth(req), workspaceId, projectId, validBody(req, lyricPlanBody).plan);
}));
const lyricSkipBody = z.strictObject({ skip: z.boolean() });
musicVideoRouter.post('/:projectId/lyric-video/skip', validate({ params: projectParams, body: lyricSkipBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return lyricVideo.skipLyricVideo(requireAuth(req), workspaceId, projectId, validBody(req, lyricSkipBody).skip);
}));
const exportText = (max: number) => z.string().trim().max(max).optional();
/** What the export dialog collects, embedded in the MP4 (title, artist, … as standard tags) and used as its file name. */
const lyricExportDetails = z.strictObject({
  title: exportText(200),
  artist: exportText(200),
  album: exportText(200),
  genre: exportText(80),
  /** Release date and time, as typed (ISO, e.g. 2026-12-24T18:00). */
  releaseAt: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/).optional(),
  copyright: exportText(200),
  isrc: z.string().trim().toUpperCase().regex(/^[A-Z]{2}-?[A-Z0-9]{3}-?\d{2}-?\d{5}$/, 'An ISRC looks like NG-A1B-26-00001').optional(),
  description: exportText(1000),
  fileName: exportText(120),
});
const lyricFinalizeBody = z.strictObject({
  assetId: uuid,
  start: z.number().min(0).max(3600),
  durationSec: z.number().min(1).max(3600),
  audioKbps: z.union([z.literal(192), z.literal(256), z.literal(320)]).optional(),
  details: lyricExportDetails.optional(),
});
musicVideoRouter.post('/:projectId/lyric-video/finalize', validate({ params: projectParams, body: lyricFinalizeBody }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return lyricVideo.finalizeLyricVideo(requireAuth(req), workspaceId, projectId, validBody(req, lyricFinalizeBody));
}));
musicVideoRouter.delete('/:projectId/lyric-video', validate({ params: projectParams }), send(async (req, res) => {
  const { workspaceId, projectId } = p(res, projectParams);
  return lyricVideo.deleteLyricVideo(requireAuth(req), workspaceId, projectId);
}));
