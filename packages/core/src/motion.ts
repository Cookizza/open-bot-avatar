/**
 * Deterministic pose model. A pose is a pure function of (seed, time, state,
 * mood, gaze, reducedMotion): no wall clock, no Math.random, so any frame can
 * be reproduced exactly (tests, SSR, scrubbing).
 */
import { BANG, DOTS, blendMarks, poseMarks, type PoseMark } from './marks.ts';
import type { AvatarMood, AvatarMotion, AvatarMotionBlend, AvatarState } from './types.ts';

/**
 * How the eyes are drawn, as numbers that blend: any two looks mix into a shape in between, so
 * the eyes morph from one to the other (see eyes.ts).
 */
export interface EyeLook {
  /** 0 = the plain pill, 1 = the happy arc. */
  arc: number;
  /** 0 = the plain pill, 1 = the flat slit of a waiting bot. Never more than `1 - arc`. */
  slit: number;
  /** 0 = the plain pill, 1 = the drooping eye of a sad bot: its lid slants down to the outside. */
  sad: number;
  /** How far the lid is set like a stern brow, low on the inside: 0..1. */
  stern: number;
  /** How far a heavy, level lid hangs over the eye, as on a sleepy one: 0..1. */
  heavy: number;
}

export interface Pose {
  /** View rotation in radians: yaw turns about the vertical axis, pitch about the horizontal. */
  yaw: number;
  pitch: number;
  /** In-plane rotation, degrees. */
  roll: number;
  /** Vertical offset (negative = up), viewBox units. */
  lift: number;
  /** Squash and stretch about the base of the body. */
  sx: number;
  sy: number;
  /** Eye look direction, -1..1 per axis. */
  gazeX: number;
  gazeY: number;
  /** 0 = open, 1 = fully closed. */
  blink: number;
  /** Extra lid narrowing per eye, 0..1. */
  squintL: number;
  squintR: number;
  eyes: EyeLook;
  /** Presence of the ribbons that circle the body: 0..1 draws them out and back in. */
  ribbons: number;
  /** Which layout the ribbons take: 0 a working turn's one hoop, 1 a celebration's cage of three. */
  cage: number;
  /**
   * How far the body's turn has carried the ribbons round, radians, signed and not wrapped: each
   * ribbon goes its own share of it, so a whole turn more does not put them back where they were.
   */
  sweep: number;
  /**
   * The marks the body gives way to (see marks.ts), each with how far it has, 0..1: a state shows
   * one, and a pose on the way from one state to another may show two. In the order of their ids.
   */
  marks: readonly PoseMark[];
  /** Presence of the tears a sad bot cries, 0..1 (see tearDrops in effects.ts). */
  tears: number;
  /** Both eyes bigger (or, below 0, smaller) by this share: wide with surprise or delight. */
  wide: number;
  /** One eye bigger than the other by this share, as under a raised brow. */
  uneven: number;
  /** How far the right eye is winked shut into an arc, 0..1. */
  wink: number;
  /** Presence of a blush on each cheek, of sparkles round the face, and of a sleeper's Zs: each 0..1 (see faceDecals in effects.ts). */
  blush: number;
  sparkle: number;
  zzz: number;
}

/** Every state and mood, in the order hosts list them. */
export const STATES: readonly AvatarState[] = [
  'idle', 'thinking', 'working', 'waiting', 'blocked', 'done',
  'listening', 'talking', 'reading', 'marking', 'sleeping', 'waving', 'timing',
  'correct', 'wrong', 'nod', 'shake', 'surprised',
];
export const MOODS: readonly AvatarMood[] = [
  'neutral', 'happy', 'sad', 'proud', 'excited', 'curious', 'encouraging', 'worried', 'sleepy', 'determined', 'cheeky', 'embarrassed',
];
/**
 * How long each reaction plays, seconds, counted from when the state began. After it the bot
 * rests as it does in idle, so a host can leave the state set or go back to idle.
 */
export const REACTION_SECONDS = { correct: 1.5, wrong: 1.4, nod: 1.1, shake: 1.2, surprised: 1.6 } as const;

export function isState(value: unknown): value is AvatarState {
  return STATES.includes(value as AvatarState);
}

export function isMood(value: unknown): value is AvatarMood {
  return MOODS.includes(value as AvatarMood);
}

/**
 * The state and mood to show, from values that may come from anywhere (a stored look, a link):
 * a state is one of STATES by name, and anything else is `idle`. `motion` is the single option
 * that came before them: `thinking` is a state, `happy` a mood. An explicit `state` or `mood`
 * wins over it.
 */
export function resolveLook(given: { state?: unknown; mood?: unknown; motion?: unknown }): { state: AvatarState; mood: AvatarMood } {
  return {
    state: isState(given.state) ? given.state : given.motion === 'thinking' ? 'thinking' : 'idle',
    mood: isMood(given.mood) ? given.mood : given.motion === 'happy' ? 'happy' : 'neutral',
  };
}

/** Resting view: turned a little and seen a little from above, so the volume reads without dominating. */
export const BASE_YAW = -0.3;
export const BASE_PITCH = 0.2;
/**
 * Following a look target: the body turns toward it by up to these angles
 * (radians, at full deflection) and the eyes use this share of their small
 * range, so the whole character looks rather than the eyes sliding alone.
 */
export const LOOK_YAW = 0.32;
export const LOOK_PITCH = 0.18;
export const LOOK_EYES = 0.7;

const TAU = Math.PI * 2;

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Stateless hash noise in [0, 1). */
export function noise(seed: number, n: number): number {
  let h = (seed ^ Math.imul(n | 0, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const smooth = (u: number) => { const x = clamp(u, 0, 1); return x * x * (3 - 2 * x); };
const mix = (a: number, b: number, k: number) => a + (b - a) * k;

/** Blink closure 0..1: one blink per ~4.2 s slot at a seeded offset, sometimes a double blink. */
export function blinkAt(seed: number, t: number): number {
  const SLOT = 4.2, DUR = 0.19;
  const slot = Math.floor(t / SLOT);
  let closure = 0;
  for (const s of [slot - 1, slot]) {
    const start = s * SLOT + 0.5 + noise(seed, s * 2) * 2.9;
    const starts = noise(seed, s * 2 + 1) > 0.8 ? [start, start + 0.34] : [start];
    for (const b of starts) {
      const u = (t - b) / DUR;
      if (u > 0 && u < 1) closure = Math.max(closure, Math.sin(Math.PI * u));
    }
  }
  return closure;
}

/** Idle eye wander: short holds between quick saccades, centered more often than not. */
export function wanderAt(seed: number, t: number): [number, number] {
  const SLOT = 1.9;
  const s = Math.floor(t / SLOT);
  const target = (k: number): [number, number] => {
    if (noise(seed, 1000 + k * 3) < 0.4) return [0, 0];
    return [(noise(seed, 1001 + k * 3) * 2 - 1) * 0.6, (noise(seed, 1002 + k * 3) * 2 - 1) * 0.35];
  };
  const a = target(s - 1), b = target(s);
  const e = smooth((t - s * SLOT) / 0.16);
  return [a[0] + (b[0] - a[0]) * e, a[1] + (b[1] - a[1]) * e];
}

/** Working: the eyes dart from one thing to the next, mostly down at the work. */
function dartAt(seed: number, t: number): [number, number] {
  const SLOT = 0.62;
  const s = Math.floor(t / SLOT);
  const target = (k: number): [number, number] => [(noise(seed, 2001 + k * 3) * 2 - 1) * 0.8, 0.1 + noise(seed, 2002 + k * 3) * 0.5];
  const a = target(s - 1), b = target(s);
  const e = smooth((t - s * SLOT) / 0.12);
  return [mix(a[0], b[0], e), mix(a[1], b[1], e)];
}

export interface PoseInput {
  seed: number;
  time: number;
  state?: AvatarState | AvatarStateDefinition;
  mood?: AvatarMood;
  /** @deprecated Use `state` and `mood`; they win when given. */
  motion?: AvatarMotion;
  /** Seconds since `state` began: `done` celebrates from then on. Without it the state is at rest. */
  stateAge?: number;
  /** Look target, -1..1 per axis (x right, y down); `weight` 0..1 fades it in over the idle pose (default 1). */
  gaze?: { x: number; y: number; weight?: number };
  reducedMotion: boolean;
  /** Extra view rotation in radians (e.g. from drag-to-turn), added to the resting view. */
  view?: { yaw: number; pitch: number };
  /** Easing in from what was shown before (see blendPoses). */
  blend?: AvatarMotionBlend;
}

/**
 * Pose part way from `a` to `b`, both taken at the same moment so either side's motion keeps
 * running. Everything is a number, the eyes' look included, so eyes morph from one shape to the
 * next and a body gives way to a mark (and back) part by part.
 */
export function blendPoses(a: Pose, b: Pose, t: number): Pose {
  const k = clamp(t, 0, 1);
  const m = (x: number, y: number) => mix(x, y, k);
  // The ribbons stay where the side that shows them has carried them: mixing a celebration's many
  // turns with a pose that has none would wind them back round while they fade.
  const sweep = a.ribbons > 0 && b.ribbons > 0 ? m(a.sweep, b.sweep) : a.ribbons > 0 ? a.sweep : b.sweep;
  // Likewise their layout: a celebration fading out keeps its cage.
  const cage = a.ribbons > 0 && b.ribbons > 0 ? m(a.cage, b.cage) : a.ribbons > 0 ? a.cage : b.cage;
  return {
    yaw: m(a.yaw, b.yaw), pitch: m(a.pitch, b.pitch), roll: m(a.roll, b.roll), lift: m(a.lift, b.lift),
    sx: m(a.sx, b.sx), sy: m(a.sy, b.sy), gazeX: m(a.gazeX, b.gazeX), gazeY: m(a.gazeY, b.gazeY),
    blink: m(a.blink, b.blink), squintL: m(a.squintL, b.squintL), squintR: m(a.squintR, b.squintR),
    eyes: { arc: m(a.eyes.arc, b.eyes.arc), slit: m(a.eyes.slit, b.eyes.slit), sad: m(a.eyes.sad, b.eyes.sad), stern: m(a.eyes.stern, b.eyes.stern), heavy: m(a.eyes.heavy, b.eyes.heavy) },
    ribbons: m(a.ribbons, b.ribbons), cage, sweep, marks: blendMarks(a.marks, b.marks, m), tears: m(a.tears, b.tears),
    wide: m(a.wide, b.wide), uneven: m(a.uneven, b.uneven), wink: m(a.wink, b.wink), blush: m(a.blush, b.blush), sparkle: m(a.sparkle, b.sparkle), zzz: m(a.zzz, b.zzz),
  };
}

export function computePose(input: PoseInput): Pose {
  const pose = statePose(input);
  const blend = input.blend;
  if (!blend || !(blend.t < 1)) return pose;
  const from = typeof blend.from === 'string' ? { motion: blend.from } : blend.from;
  // A change of mood alone keeps the state's clock running on both sides, so a turn under way
  // stays one turn; a state that was left is held at the age it had.
  const stateAge = stateId(lookOf(from).state) === stateId(lookOf(input).state) ? input.stateAge : from.age;
  const before = computePose({ ...input, state: from.state, mood: from.mood, motion: from.motion, stateAge, blend: from.blend });
  return blendPoses(before, pose, Number.isFinite(blend.t) ? blend.t : 1);
}

/**
 * Done celebrates in cycles, timed as PR #14 measured the Grok Bot demo: the ribbons go round
 * DONE_SWEEPS times while the body turns DONE_SWEEPS / 3 times (see celebration), then they draw
 * back in and the bot rests. DONE_TURN_S covers the turn and the drawing in. A cycle lasts
 * DONE_CYCLE_S or up to a seventh longer, differently for each avatar, so several done bots on a
 * page drift apart instead of turning together.
 */
export const DONE_TURN_S = 3.87;
export const DONE_CYCLE_S = 6.2;
const DONE_SWEEPS = 9;
/**
 * How long the ribbons take to draw back in, seconds: they start once the turn has slowed below
 * about 0.9 rad/s, 3.37 s in, and are gone at DONE_TURN_S.
 */
const DONE_DRAW_IN_S = 0.5;

/**
 * A working bot gets on with it and every so often throws itself into the work: a band of
 * ribbons sweeps once round it, easing in like a spring settling, then draws back in. The first comes WORK_FIRST_S
 * (plus up to WORK_FIRST_JITTER_S) after the state begins, then one every WORK_GAP_S, each up to
 * WORK_JITTER_S late, so several working bots do not turn together. A turn takes WORK_TURN_S.
 */
const WORK_FIRST_S = 1.2;
const WORK_FIRST_JITTER_S = 1.2;
const WORK_GAP_S = 7.5;
const WORK_JITTER_S = 1.5;
const WORK_TURN_S = 1.5;
/** How quickly a working turn eases in to its full circle, per second: a critically damped spring's rate. */
const WORK_EASE = 6.2;

/**
 * Where a working bot is in its turns `age` seconds into the state: how far into the current
 * turn (seconds), or null between turns.
 */
function workTurn(seed: number, age: number): number | null {
  const first = WORK_FIRST_S + WORK_FIRST_JITTER_S * noise(seed, 41);
  if (age < first) return null;
  const n = Math.floor((age - first) / WORK_GAP_S);
  // A turn may start up to WORK_JITTER_S late, so the one before may still be running.
  for (const k of [n, n - 1]) {
    if (k < 0) continue;
    const start = first + k * WORK_GAP_S + (k ? WORK_JITTER_S * noise(seed, 60 + k) : 0);
    if (age >= start && age < start + WORK_TURN_S) return age - start;
  }
  return null;
}

/** An angle as the nearest way round to it, -π..π, so a blend never unwinds whole turns. */
const near = (angle: number) => angle - TAU * Math.round(angle / TAU);

/**
 * How far a celebration's ribbons have gone round `t` seconds in, radians, on PR #14's curve: half
 * a radian of wind-up the other way over 0.24 s, a speed-up to a steady run, then from 2.54 s a
 * slow-down that lands, at 3.79 s, on DONE_SWEEPS whole turns.
 */
const CELEBRATION_END_S = 3.79;
const CELEBRATION_SPEED = (DONE_SWEEPS * TAU + 0.5) / 2.4625;
function celebration(t: number): number {
  const v = CELEBRATION_SPEED;
  if (t <= 0) return 0;
  if (t < 0.24) return -0.25 * (1 - Math.cos((Math.PI * t) / 0.24));
  if (t < 0.54) return -0.5 + (v * (t - 0.24) ** 2) / 0.6;
  if (t < 2.54) return -0.5 + v * (t - 0.39);
  if (t < CELEBRATION_END_S) return -0.5 + v * 2.15 + (1.25 * v * (1 - (1 - (t - 2.54) / 1.25) ** 4)) / 4;
  return DONE_SWEEPS * TAU;
}

/** What a state works its pose out from. */
export interface StateContext {
  /** The avatar's own seed, for noise that differs from one avatar to the next. */
  seed: number;
  /** The animation clock as given, seconds. */
  time: number;
  /** The clock offset per avatar, so several on a page do not move in lockstep; 0 under reduced motion. */
  t: number;
  /** Seconds since the state began, where the host gave it (see PoseInput.stateAge). */
  stateAge: number | undefined;
  mood: AvatarMood;
  reducedMotion: boolean;
  /** 1, or 0 under reduced motion: a factor for motion that should stop. */
  live: number;
  /** How much of its idle turning the body keeps: less while it attends to a look target. */
  sway: number;
  /** A sine of this period (seconds) on the clock; 0 under reduced motion. */
  wave(period: number, phase?: number): number;
  /** The pose a state starts from: the resting view, eyes open and shaped by the mood, no ribbons or marks. */
  base: Pose;
  /**
   * The calm pose of a bot with nothing to do, for a state that keeps the body: it breathes,
   * sways, blinks and looks around. `pace` stretches its periods (default 1; `done` rests at 1.25).
   */
  rest(pace?: number): Pose;
}

/**
 * A state: what the bot does while it is in it, as a pose for each moment. The six of
 * AvatarState are definitions (see stateDefinition), and a host can pass one of its own wherever
 * a state is taken.
 *
 * @experimental A definition of a host's own is written against Pose and StateContext, the
 * renderer's own model of a pose. Fields of either may be renamed or removed in a minor release
 * while this settles; the six names are not affected.
 */
export interface AvatarStateDefinition {
  /**
   * Names the state. Two definitions with one id are the same state: changing between them is
   * not a change of state, so nothing eases and the state's age runs on.
   */
  id: string;
  /**
   * The pose at one moment: what differs from the context's `base`. A pure function of the
   * context, so a frame can be drawn again exactly. Under `reducedMotion` it returns a pose that
   * holds still. The look target and the view are applied on top.
   */
  pose(ctx: StateContext): Partial<Pose>;
  /**
   * The age the state has when an avatar mounts in it, seconds (default 0: it starts afresh).
   * `done` mounts past its celebration, as if it had just finished.
   */
  startAge?: number;
}

/** The calm pose of a bot with nothing to do: it breathes, sways, blinks and looks around. */
function rest({ seed, t, reducedMotion, sway, wave, base }: Omit<StateContext, 'rest'>, pace: number): Pose {
  const pose = { ...base };
  pose.yaw += 0.07 * sway * wave(6.1 * pace);
  pose.pitch += 0.04 * sway * wave(4.7 * pace, 1);
  pose.roll = 1.6 * wave(5.3 * pace, 2);
  pose.lift = reducedMotion ? 0 : -0.45 * (1 - Math.cos((TAU * t) / (3.4 * pace)));
  const breath = wave(3.4 * pace, -Math.PI / 2);
  pose.sy = 1 + 0.012 * breath;
  pose.sx = 1 - 0.008 * breath;
  if (!reducedMotion) {
    pose.blink = blinkAt(seed, t);
    [pose.gazeX, pose.gazeY] = wanderAt(seed, t);
  }
  return pose;
}


/** What a mood does to the face in every state: the eyes' look, and what is drawn round them. */
interface MoodFace {
  eyes?: Partial<EyeLook>;
  tears?: number;
  wide?: number;
  uneven?: number;
  blush?: number;
  sparkle?: number;
}
const MOOD_FACES: Partial<Record<AvatarMood, MoodFace>> = {
  happy: { eyes: { arc: 1 } },
  sad: { eyes: { sad: 1 }, tears: 1 },
  proud: { eyes: { arc: 1 }, sparkle: 0.85 },
  excited: { wide: 0.2, sparkle: 1 },
  curious: { uneven: 0.26 },
  encouraging: { eyes: { arc: 1 }, blush: 0.55 },
  worried: { eyes: { sad: 0.75 }, wide: -0.06 },
  sleepy: { eyes: { heavy: 1 } },
  determined: { eyes: { stern: 0.62 } },
  cheeky: { uneven: 0.08 },
  embarrassed: { eyes: { sad: 0.35 }, blush: 1 },
};
/** How often a cheeky bot winks, seconds. */
const WINK_S = 3.6;

/** Where in a cycle of `period` seconds the clock is, 0..1; `still` under reduced motion. */
const cycle = (ctx: Pick<StateContext, 't' | 'reducedMotion'>, period: number, still = 0) =>
  ctx.reducedMotion ? still : (((ctx.t % period) + period) % period) / period;

/** What a bot with nothing to do does in a mood, where that is more than resting with the mood's face. */
const MOOD_IDLES: Partial<Record<AvatarMood, (ctx: StateContext) => Pose>> = {
  // Proud: chest out, chin up, swaying slowly from side to side.
  proud(ctx) {
    const pose = ctx.rest(1.3);
    pose.pitch += 0.1;
    pose.sy += 0.035;
    pose.sx -= 0.01;
    pose.lift -= 0.5;
    pose.roll = 3.2 * ctx.wave(3.6);
    pose.gazeX = 0; pose.gazeY = 0;
    return pose;
  },
  // Excited: it cannot keep still, bouncing fast on the spot and leaning from side to side.
  excited(ctx) {
    const pose = ctx.rest();
    const p = cycle(ctx, 0.46, 0.5);
    const air = 4 * p * (1 - p);
    pose.lift = -1.5 * air * ctx.live;
    pose.sy = 1 + 0.035 * (air - 0.5) * ctx.live;
    pose.sx = 1 - 0.022 * (air - 0.5) * ctx.live;
    pose.roll = 3.4 * ctx.wave(0.92);
    pose.yaw += 0.07 * ctx.wave(1.84, 0.5);
    pose.gazeX *= 0.4; pose.gazeY = -0.15;
    return pose;
  },
  // Curious: head on one side, leaning in to look, then on the other.
  curious(ctx) {
    const pose = ctx.rest(1.2);
    const lean = ctx.reducedMotion ? 1 : Math.tanh(2.4 * Math.sin((TAU * ctx.t) / 6.4));
    pose.roll = 8.5 * lean;
    pose.yaw += 0.1 * lean;
    pose.pitch -= 0.05;
    pose.sy += 0.012;
    pose.gazeX = clamp(0.35 * lean + 0.4 * pose.gazeX, -1, 1);
    pose.gazeY = -0.1;
    return pose;
  },
  // Encouraging: a slow, warm nod, looking straight at you.
  encouraging(ctx) {
    const pose = ctx.rest(1.15);
    const p = cycle(ctx, 2.6);
    const nod = p < 0.4 ? Math.sin((Math.PI * p) / 0.4) ** 2 : 0;
    pose.pitch -= 0.13 * nod;
    pose.lift += 0.5 * nod;
    pose.roll = 2.5 + 1.2 * ctx.wave(5.2);
    pose.gazeX = 0; pose.gazeY = 0;
    return pose;
  },
  // Worried: shrunk a little, glancing from side to side, with a small shiver now and then.
  worried(ctx) {
    const pose = ctx.rest(0.9);
    const p = cycle(ctx, 3.1);
    const shiver = p < 0.22 ? Math.sin((TAU * p) / 0.055) * (1 - p / 0.22) : 0;
    pose.sy -= 0.02;
    pose.sx += 0.008 + 0.006 * shiver;
    pose.roll = 1.1 * shiver + 1.5 * ctx.wave(4.4);
    pose.pitch -= 0.03;
    const glance = ctx.reducedMotion ? 0.5 : Math.tanh(3 * Math.sin((TAU * ctx.t) / 2.3));
    pose.gazeX = 0.6 * glance;
    pose.gazeY = 0.12;
    return pose;
  },
  // Sleepy: slow and heavy, the head sinking until it catches itself.
  sleepy(ctx) {
    const pose = ctx.rest(1.8);
    const p = cycle(ctx, 5.4, 0.5);
    const sink = p < 0.8 ? smooth(p / 0.8) : 1 - smooth((p - 0.8) / 0.07);
    pose.pitch -= 0.14 * sink;
    pose.roll = 5 * sink + 1.2 * ctx.wave(7);
    pose.lift += 0.7 * sink;
    pose.blink = clamp(pose.blink + 0.5 * sink, 0, 1);
    pose.gazeX *= 0.3; pose.gazeY = 0.25 * sink;
    return pose;
  },
  // Determined: set forward and steady, eyes fixed ahead, with a small firm bob.
  determined(ctx) {
    const pose = ctx.rest(0.8);
    pose.pitch -= 0.07;
    pose.yaw *= 0.6;
    pose.roll *= 0.3;
    pose.sy -= 0.012;
    pose.sx += 0.014;
    pose.lift = -0.35 * (0.5 + 0.5 * ctx.wave(1.1)) * ctx.live;
    pose.gazeX = 0; pose.gazeY = -0.05;
    return pose;
  },
  // Cheeky: a wiggle from side to side, head cocked, while it winks.
  cheeky(ctx) {
    const pose = ctx.rest();
    pose.roll = -6 + 3 * ctx.wave(1.3);
    pose.yaw += 0.09 * ctx.wave(2.6, 0.4);
    pose.lift = -0.5 * (0.5 + 0.5 * ctx.wave(0.65)) * ctx.live;
    pose.gazeX = 0.25; pose.gazeY = -0.1;
    return pose;
  },
  // Embarrassed: turned half away, looking at the floor, peeking back now and then.
  embarrassed(ctx) {
    const pose = ctx.rest(1.3);
    const p = cycle(ctx, 4.8);
    const peek = smooth((p - 0.62) / 0.08) * smooth((0.9 - p) / 0.08);
    pose.yaw += 0.2 * (1 - 0.7 * peek);
    pose.pitch -= 0.08;
    pose.roll = 4;
    pose.sy -= 0.02;
    pose.sx += 0.008;
    pose.gazeX = mix(0.7, -0.25, peek);
    pose.gazeY = mix(0.55, 0.05, peek);
    return pose;
  },
};

/** How far into a reaction a bot is, seconds, or null once it is over (or was never timed, or motion is reduced). */
function reacting(ctx: StateContext, seconds: number): number | null {
  const age = ctx.stateAge;
  if (ctx.reducedMotion || !Number.isFinite(age)) return null;
  return (age as number) >= 0 && (age as number) < seconds ? (age as number) : null;
}
/** Rises over `attack` seconds, holds, and is back at 0 by `end`, having eased out over `release`. */
const envelope = (age: number, attack: number, end: number, release: number) => smooth(age / attack) * smooth((end - age) / release);

/** The states past the first six: what a helper does with someone, and its reactions. */
const HELPER_STATES = {
  listening: {
    id: 'listening',
    // All ears: leaning in with its head a little on one side, eyes wide and on you, nodding along now and then.
    pose(ctx) {
      const pose = ctx.rest(1.2);
      const p = cycle(ctx, 3.3);
      const nod = p < 0.3 ? Math.sin((Math.PI * p) / 0.3) ** 2 : 0;
      pose.pitch -= 0.06 + 0.09 * nod;
      pose.lift += 0.3 * nod;
      pose.roll = 5.5 + 1 * ctx.wave(6.3);
      pose.yaw *= 0.5;
      pose.sy += 0.015;
      pose.wide = ctx.base.wide + 0.08;
      pose.gazeX = 0; pose.gazeY = -0.05;
      return pose;
    },
  },
  talking: {
    id: 'talking',
    // No mouth, so the whole body speaks: a bob for every syllable, uneven as speech is, with a pause for breath.
    pose(ctx) {
      const { seed, t, reducedMotion } = ctx;
      const pose = ctx.rest();
      pose.gazeX = 0; pose.gazeY = 0;
      if (reducedMotion) return pose;
      const SYL = 0.21;
      const n = Math.floor(t / SYL), u = t / SYL - n;
      // About one beat in five is a pause.
      const loud = (k: number) => (noise(seed, 900 + Math.floor(k / 6)) < 0.22 && k % 6 > 3 ? 0 : 0.45 + 0.55 * noise(seed, 300 + k));
      const beat = Math.sin(Math.PI * u) ** 1.5 * loud(n);
      pose.lift = -0.85 * beat;
      pose.sy = 1 + 0.03 * beat;
      pose.sx = 1 - 0.018 * beat;
      pose.pitch += 0.03 * beat;
      pose.roll = 2.4 * Math.sin((TAU * t) / 2.9) + 1.2 * (noise(seed, 500 + Math.floor(t / 0.84)) - 0.5);
      pose.yaw += 0.06 * Math.sin((TAU * t) / 3.7);
      return pose;
    },
  },
  reading: {
    id: 'reading',
    // Head down over a page: the eyes travel along a line, flick back and start the next.
    pose(ctx) {
      const pose = ctx.rest(1.4);
      const line = cycle(ctx, 1.9, 0.4), page = cycle(ctx, 1.9 * 4, 0.3);
      const along = line < 0.86 ? line / 0.86 : 1 - smooth((line - 0.86) / 0.14);
      pose.pitch -= 0.1;
      pose.roll = 1.5;
      pose.yaw += 0.05 * (along - 0.5);
      pose.gazeX = -0.7 + 1.4 * along;
      pose.gazeY = 0.35 + 0.4 * page;
      pose.squintL = 0.15; pose.squintR = 0.15;
      return pose;
    },
  },
  marking: {
    id: 'marking',
    // Going through someone's work: it reads an answer closely, then gives it a brisk tick of the head, and on to the next.
    pose(ctx) {
      const pose = ctx.rest(1.1);
      const p = cycle(ctx, 2.4, 0.3);
      const along = smooth(p / 0.62);
      const tick = p > 0.66 && p < 0.9 ? Math.sin((Math.PI * (p - 0.66)) / 0.24) : 0;
      pose.pitch -= 0.09 + 0.1 * tick;
      pose.lift += 0.5 * tick;
      pose.roll = -3 + 6 * along * (1 - tick);
      pose.yaw += 0.07 * (along - 0.5);
      pose.gazeX = -0.6 + 1.2 * along;
      pose.gazeY = 0.45;
      pose.squintL = 0.3; pose.squintR = 0.3;
      return pose;
    },
  },
  sleeping: {
    id: 'sleeping',
    // Fast asleep: eyes shut, slumped to one side, breathing deep and slow while the Zs drift up.
    pose(ctx) {
      const { base } = ctx;
      const pose = { ...base };
      const breath = ctx.wave(4.6, -Math.PI / 2);
      pose.pitch -= 0.1;
      pose.roll = 9 + 0.8 * breath;
      pose.lift = 0.6 - 0.35 * breath;
      pose.sy = 0.975 + 0.03 * breath;
      pose.sx = 1.012 - 0.016 * breath;
      pose.eyes = { ...base.eyes, arc: 0, slit: 1 };
      pose.gazeY = 0.3;
      pose.tears = 0; pose.sparkle = 0; pose.wink = 0; pose.wide = 0; pose.uneven = 0;
      pose.zzz = 1;
      return pose;
    },
  },
  waving: {
    id: 'waving',
    // Hello! With no arms it waves all of itself: a quick wag from side to side with a hop, a breather, and again.
    pose(ctx) {
      const { base } = ctx;
      const pose = ctx.rest();
      const p = cycle(ctx, 3.2, 0.2) * 3.2;
      const on = ctx.reducedMotion ? 1 : envelope(p, 0.18, 1.7, 0.35);
      const wag = ctx.reducedMotion ? 1 : Math.sin((TAU * p) / 0.42);
      pose.roll = mix(pose.roll, 13 * wag, on);
      pose.lift -= 1.3 * on * ctx.live * (0.5 + 0.5 * Math.abs(wag));
      pose.yaw += 0.05 * wag * on;
      pose.pitch += 0.04 * on;
      pose.eyes = { ...base.eyes, arc: Math.max(base.eyes.arc, on) };
      pose.gazeX *= 1 - on; pose.gazeY *= 1 - on;
      return pose;
    },
  },
  timing: {
    id: 'timing',
    // Keeping time: it tocks from side to side like a metronome, once a second, eyes going with it.
    pose(ctx) {
      const { base } = ctx;
      const pose = { ...base };
      const beat = ctx.reducedMotion ? 0.5 : ctx.t;
      const n = Math.floor(beat), u = beat - n;
      const side = n % 2 ? 1 : -1;
      // Each tock swings across and settles with a small overshoot.
      const e = 9 * u;
      const swing = side * (1 - 2 * (1 + e) * Math.exp(-e));
      pose.roll = 7 * swing;
      pose.lift = -0.5 * Math.exp(-6 * u) * ctx.live;
      pose.gazeX = 0.5 * swing;
      pose.gazeY = -0.05;
      pose.squintL = 0.12; pose.squintR = 0.12;
      if (!ctx.reducedMotion) pose.blink = blinkAt(ctx.seed, ctx.t);
      return pose;
    },
  },
  correct: {
    id: 'correct',
    startAge: REACTION_SECONDS.correct,
    // Yes! A quick crouch, a hop with happy eyes and a twinkle, and a soft landing.
    pose(ctx) {
      const pose = ctx.rest();
      const age = reacting(ctx, REACTION_SECONDS.correct);
      if (age === null) return pose;
      const on = envelope(age, 0.1, REACTION_SECONDS.correct, 0.4);
      const crouch = Math.sin(Math.PI * clamp(age / 0.16, 0, 1));
      const u = clamp((age - 0.14) / 0.5, 0, 1), air = 4 * u * (1 - u);
      const land = Math.sin(Math.PI * clamp((age - 0.64) / 0.22, 0, 1));
      pose.lift = mix(pose.lift, -4.2 * air, on);
      pose.sy = 1 - 0.08 * crouch + 0.06 * air - 0.07 * land;
      pose.sx = 1 + 0.06 * crouch - 0.035 * air + 0.055 * land;
      pose.roll = mix(pose.roll, 5 * Math.sin(TAU * u), on);
      pose.eyes = { ...ctx.base.eyes, arc: Math.max(ctx.base.eyes.arc, on), sad: ctx.base.eyes.sad * (1 - on) };
      pose.tears = ctx.base.tears * (1 - on);
      pose.sparkle = Math.max(ctx.base.sparkle, on);
      pose.gazeX *= 1 - on; pose.gazeY *= 1 - on;
      return pose;
    },
  },
  wrong: {
    id: 'wrong',
    startAge: REACTION_SECONDS.wrong,
    // Not quite. Kind, never a telling-off: a small sink, a soft look and two gentle shakes of the head.
    pose(ctx) {
      const pose = ctx.rest();
      const age = reacting(ctx, REACTION_SECONDS.wrong);
      if (age === null) return pose;
      const on = envelope(age, 0.16, REACTION_SECONDS.wrong, 0.45);
      const shake = Math.sin((TAU * clamp((age - 0.12) / 0.8, 0, 1)) * 2) * (1 - clamp((age - 0.12) / 0.8, 0, 1) * 0.5);
      pose.yaw += 0.13 * shake * on;
      pose.pitch -= 0.05 * on;
      pose.lift += 0.7 * on;
      pose.sy -= 0.03 * on;
      pose.sx += 0.015 * on;
      pose.roll = mix(pose.roll, 3, on);
      pose.eyes = { ...ctx.base.eyes, sad: Math.max(ctx.base.eyes.sad, 0.55 * on), arc: ctx.base.eyes.arc * (1 - on) };
      pose.gazeX = mix(pose.gazeX, 0, on); pose.gazeY = mix(pose.gazeY, 0.2, on);
      return pose;
    },
  },
  nod: {
    id: 'nod',
    startAge: REACTION_SECONDS.nod,
    // Yes: two nods, the second smaller.
    pose(ctx) {
      const pose = ctx.rest();
      const age = reacting(ctx, REACTION_SECONDS.nod);
      if (age === null) return pose;
      const on = envelope(age, 0.1, REACTION_SECONDS.nod, 0.3);
      const u = clamp(age / 0.9, 0, 1);
      const dip = Math.sin(Math.PI * ((u * 2) % 1)) ** 2 * (u < 0.5 ? 1 : 0.6);
      pose.pitch -= 0.2 * dip;
      pose.lift += 0.9 * dip;
      pose.sy -= 0.015 * dip;
      pose.yaw = mix(pose.yaw, ctx.base.yaw, on);
      pose.gazeX *= 1 - on; pose.gazeY *= 1 - on;
      return pose;
    },
  },
  shake: {
    id: 'shake',
    startAge: REACTION_SECONDS.shake,
    // No: the head goes from side to side three times, dying away.
    pose(ctx) {
      const pose = ctx.rest();
      const age = reacting(ctx, REACTION_SECONDS.shake);
      if (age === null) return pose;
      const on = envelope(age, 0.1, REACTION_SECONDS.shake, 0.3);
      const u = clamp(age / 1.0, 0, 1);
      const turn = Math.sin(TAU * 3 * u) * (1 - 0.6 * u);
      pose.yaw = mix(pose.yaw, ctx.base.yaw, on) + 0.24 * turn * on;
      pose.roll = mix(pose.roll, 2 * turn, on);
      pose.gazeX = mix(pose.gazeX, 0.3 * turn, on); pose.gazeY *= 1 - on;
      pose.squintL = 0.15 * on; pose.squintR = 0.15 * on;
      return pose;
    },
  },
  surprised: {
    id: 'surprised',
    startAge: REACTION_SECONDS.surprised,
    // Oh! It starts back and up with its eyes wide, hangs there a moment, and settles.
    pose(ctx) {
      const pose = ctx.rest();
      const age = reacting(ctx, REACTION_SECONDS.surprised);
      if (age === null) return pose;
      const on = envelope(age, 0.07, REACTION_SECONDS.surprised, 0.5);
      const e = 14 * age;
      const jolt = (1 - (1 + e) * Math.exp(-e)) * on + 0.5 * e * Math.exp(-e);
      pose.lift = mix(pose.lift, -2.4, clamp(jolt, 0, 1.3));
      pose.sy = 1 + 0.07 * jolt;
      pose.sx = 1 - 0.04 * jolt;
      pose.pitch += 0.1 * jolt;
      pose.roll = mix(pose.roll, 0, on);
      pose.wide = ctx.base.wide + 0.34 * on;
      pose.eyes = { ...ctx.base.eyes, arc: ctx.base.eyes.arc * (1 - on), sad: ctx.base.eyes.sad * (1 - on), stern: ctx.base.eyes.stern * (1 - on), heavy: ctx.base.eyes.heavy * (1 - on) };
      pose.blink = pose.blink * (1 - on);
      pose.gazeX *= 1 - on; pose.gazeY *= 1 - on;
      return pose;
    },
  },
} satisfies Partial<Record<AvatarState, AvatarStateDefinition>>;

/** How often a sad bot sobs, seconds. */
const SOB_S = 3.4;

const STATE_DEFINITIONS: Record<AvatarState, AvatarStateDefinition> = {
  idle: {
    id: 'idle',
    pose(ctx) {
      if (ctx.mood === 'sad') {
        // With nothing to do, a sad bot hangs its head, looks at the floor and sobs now and then.
        const { t, reducedMotion } = ctx;
        const pose = ctx.rest(1.5);
        pose.pitch -= 0.09;
        pose.gazeX *= 0.4;
        pose.gazeY = clamp(0.5 + 0.3 * pose.gazeY, -1, 1);
        pose.sy -= 0.02;
        pose.sx += 0.012;
        // A sob: two quick shudders that die away, every SOB_S.
        const into = reducedMotion ? 1 : ((t % SOB_S) + SOB_S) % SOB_S;
        const sob = into < 0.6 ? Math.sin((TAU * into) / 0.3) * (1 - into / 0.6) : 0;
        pose.lift -= 0.7 * Math.max(0, sob);
        pose.sy += 0.022 * sob;
        pose.sx -= 0.012 * sob;
        pose.roll += 0.9 * sob;
        return pose;
      }
      const own = MOOD_IDLES[ctx.mood];
      if (own) return own(ctx);
      if (ctx.mood !== 'happy') return ctx.rest();
      // With nothing to do, a happy bot hops.
      const { t, reducedMotion, live, wave } = ctx;
      const pose = { ...ctx.base };
      const period = 0.92;
      const p = reducedMotion ? 0.5 : ((t % period) + period) % period / period;
      const air = 4 * p * (1 - p);
      const land = reducedMotion ? 0 : clamp(1 - Math.min(p, 1 - p) / 0.12, 0, 1);
      pose.lift = reducedMotion ? 0 : -3.2 * air;
      pose.sy = 1 - 0.09 * land + 0.03 * air * live;
      pose.sx = 1 + 0.07 * land - 0.015 * air * live;
      pose.roll = 4.5 * wave(period * 2);
      pose.yaw += 0.1 * wave(period * 2, 0.6);
      return pose;
    },
  },
  thinking: {
    id: 'thinking',
    // Looks up and away while it gives way to the three dots.
    pose({ seed, t, reducedMotion, live, sway, wave, base }) {
      const pose = { ...base };
      pose.yaw += 0.12 + 0.05 * sway * wave(7.3);
      pose.pitch += 0.08;
      pose.roll = -5 + 1.4 * wave(4.1);
      pose.lift = -0.5 * (1 - Math.cos((TAU * t) / 5.2)) * live;
      pose.gazeX = 0.55 + 0.3 * wave(5.6);
      pose.gazeY = -0.8;
      pose.squintL = 0.22;
      pose.squintR = 0.32 + 0.1 * wave(3.1);
      if (!reducedMotion) pose.blink = blinkAt(seed, t * 0.7);
      pose.marks = [{ mark: DOTS, weight: 1 }];
      return pose;
    },
  },
  working: {
    id: 'working',
    // Bent over the work and busy: a quick steady bob and eyes darting across it, and every so
    // often a turn with a band of ribbons sweeping round it.
    pose({ seed, time, t, stateAge, reducedMotion, live, sway, wave, base }) {
      const pose = { ...base };
      const beat = wave(0.7);
      pose.yaw += 0.08 * sway * wave(2.3, 0.4);
      pose.pitch -= 0.05;
      pose.roll = 3 + 0.6 * beat;
      pose.lift = -0.3 * (0.5 + 0.5 * beat) * live;
      pose.sy = 0.99 - 0.008 * beat;
      pose.sx = 1.005 + 0.005 * beat;
      pose.squintL = 0.25;
      pose.squintR = 0.25;
      if (reducedMotion) {
        pose.gazeX = 0.15;
        pose.gazeY = 0.3;
      } else {
        [pose.gazeX, pose.gazeY] = dartAt(seed, t);
        pose.blink = blinkAt(seed, t * 1.3);
      }
      // Counted from when the state began; without an age, from the clock.
      const age = Number.isFinite(stateAge) ? Math.max(0, stateAge as number) : Math.max(0, time);
      const into = reducedMotion ? null : workTurn(seed, age);
      if (into !== null) {
        // A full circle that eases in like a spring settling. The band rides it round, out at the
        // start and back in at the end; the body keeps facing the work, leaning into the sweep, and
        // the eyes follow the band across.
        const e = WORK_EASE * into;
        const turn = TAU * (1 - (1 + e) * Math.exp(-e));
        const swell = Math.sin(turn / 2);
        pose.ribbons = clamp(into / 0.16, 0, 1) * clamp((WORK_TURN_S - into) / 0.5, 0, 1);
        pose.sweep = turn;
        pose.yaw += 0.22 * swell;
        pose.roll += 3 * swell;
        pose.lift -= 1.2 * swell;
        pose.gazeX = clamp(pose.gazeX * (1 - swell) - 0.85 * Math.sin(turn), -1, 1);
        pose.gazeY = pose.gazeY * (1 - swell) - 0.3 * swell;
      }
      return pose;
    },
  },
  waiting: {
    id: 'waiting',
    // Leans to one side, eyes flattened to slits, glancing off at whatever it is waiting on.
    // Now and then it sighs. A happy bot keeps its arcs.
    pose({ seed, t, reducedMotion, live, sway, wave, base }) {
      const pose = { ...base };
      const p = reducedMotion ? 0 : ((t % 6.5) + 6.5) % 6.5 / 6.5;
      // One breath in and out over the first third of the cycle.
      const sigh = Math.sin(TAU * clamp(p / 0.33, 0, 1));
      pose.yaw += 0.04 * sway * wave(7.4);
      pose.pitch += 0.02 + 0.03 * sigh;
      pose.roll = 7 + 1.2 * wave(6.4, 2);
      pose.lift = -0.3 * (1 - Math.cos((TAU * t) / 6.5)) * live;
      pose.sy = 1 + 0.025 * sigh;
      pose.sx = 1 - 0.012 * sigh;
      pose.gazeX = 0.5 + 0.15 * wave(8.2);
      pose.gazeY = 0.1;
      pose.eyes = { ...base.eyes, slit: 1 - base.eyes.arc };
      if (!reducedMotion) pose.blink = blinkAt(seed, t * 0.6);
      return pose;
    },
  },
  blocked: {
    id: 'blocked',
    // Stops still while it gives way to the exclamation mark.
    pose: () => ({ sy: 1.02, sx: 0.99, marks: [{ mark: BANG, weight: 1 }] }),
  },
  done: {
    id: 'done',
    startAge: DONE_TURN_S,
    // Celebrates: a few turns with ribbons flying round it, then a rest, content and a little
    // slower than idle, and after a while again, the other way round.
    pose(ctx) {
      const { seed, stateAge, reducedMotion } = ctx;
      const pose = ctx.rest(1.25);
      // Counted from when the state began. Without an age it is at rest.
      const age = !reducedMotion && Number.isFinite(stateAge) ? Math.max(0, stateAge as number) : DONE_TURN_S;
      const length = DONE_CYCLE_S * (1 + 0.15 * noise(seed, 31));
      const cycle = Math.floor(age / length), since = age - cycle * length;
      if (since < DONE_TURN_S) {
        const swell = Math.sin((Math.PI * since) / DONE_TURN_S);
        const way = cycle % 2 ? -1 : 1;
        const sweep = celebration(since) * way;
        // The body turns a third as often as the ribbons go round.
        pose.yaw += near(sweep / 3);
        pose.lift -= 2.2 * swell;
        pose.sy += 0.04 * swell;
        // All the ribbons out at full strength while the turn is quick, drawn back in as it settles.
        pose.ribbons = clamp(since / 0.1, 0, 1) * clamp((DONE_TURN_S - since) / DONE_DRAW_IN_S, 0, 1);
        pose.cage = 1;
        // The ribbons only set off once the turn goes forward: the wind-up does not carry them.
        pose.sweep = way * Math.max(0, celebration(since));
      }
      return pose;
    },
  },
  ...HELPER_STATES,
};

export function isStateDefinition(value: unknown): value is AvatarStateDefinition {
  const v = value as AvatarStateDefinition | null;
  return typeof v === 'object' && v !== null && typeof v.id === 'string' && typeof v.pose === 'function';
}

/** The definition of a state: one of the six by name, or the host's own as it is. */
export function stateDefinition(state: AvatarState | AvatarStateDefinition): AvatarStateDefinition {
  return typeof state === 'string' ? STATE_DEFINITIONS[state] : state;
}

/** What names a state: two states with one id are the same state. */
export function stateId(state: AvatarState | AvatarStateDefinition): string {
  return typeof state === 'string' ? state : state.id;
}

/**
 * The state and mood to show, where the state may be a definition of the host's own. Anything
 * else resolves as in resolveLook.
 */
export function lookOf(given: { state?: unknown; mood?: unknown; motion?: unknown }): { state: AvatarState | AvatarStateDefinition; mood: AvatarMood } {
  const named = resolveLook(given);
  return isStateDefinition(given.state) ? { state: given.state, mood: named.mood } : named;
}

const POSE_NUMBERS = ['yaw', 'pitch', 'roll', 'lift', 'sx', 'sy', 'gazeX', 'gazeY', 'blink', 'squintL', 'squintR', 'ribbons', 'cage', 'sweep', 'tears', 'wide', 'uneven', 'wink', 'blush', 'sparkle', 'zzz'] as const;

/**
 * What a state's pose returned, laid over the base pose. A definition is a host's code: a field it
 * leaves out, or gives no usable value for (not a finite number, not a list of marks), keeps the
 * base's, so a slip in one field cannot empty the frame.
 */
function laid(base: Pose, given: Partial<Pose> | undefined): Pose {
  const pose = { ...base };
  if (typeof given !== 'object' || given === null) return pose;
  const number = (v: unknown, or: number) => (typeof v === 'number' && Number.isFinite(v) ? v : or);
  for (const key of POSE_NUMBERS) pose[key] = number(given[key], base[key]);
  pose.eyes = { arc: number(given.eyes?.arc, base.eyes.arc), slit: number(given.eyes?.slit, base.eyes.slit), sad: number(given.eyes?.sad, base.eyes.sad), stern: number(given.eyes?.stern, base.eyes.stern), heavy: number(given.eyes?.heavy, base.eyes.heavy) };
  if (given.marks !== undefined) pose.marks = poseMarks(given.marks);
  return pose;
}

function statePose(input: PoseInput): Pose {
  const { seed, time, gaze, reducedMotion, view } = input;
  const { state, mood } = lookOf(input);
  // Per-avatar phase offset so several avatars on a page do not move in lockstep.
  const t = reducedMotion ? 0 : time + noise(seed, 7) * 10;
  const given = gaze && Number.isFinite(gaze.x) && Number.isFinite(gaze.y)
    ? [clamp(gaze.x, -1, 1), clamp(gaze.y, -1, 1)] as [number, number]
    : null;
  const weight = given ? (Number.isFinite(gaze?.weight) ? clamp(gaze?.weight as number, 0, 1) : 1) : 0;

  const base: Pose = {
    yaw: BASE_YAW, pitch: BASE_PITCH, roll: 0, lift: 0, sx: 1, sy: 1,
    gazeX: 0, gazeY: 0, blink: 0, squintL: 0, squintR: 0,
    eyes: { arc: 0, slit: 0, sad: 0, stern: 0, heavy: 0 }, ribbons: 0, cage: 0, sweep: 0, marks: [],
    tears: 0, wide: 0, uneven: 0, wink: 0, blush: 0, sparkle: 0, zzz: 0,
  };
  const face = MOOD_FACES[mood] ?? {};
  Object.assign(base.eyes, face.eyes);
  for (const key of ['tears', 'wide', 'uneven', 'blush', 'sparkle'] as const) base[key] = face[key] ?? 0;
  // A cheeky bot winks every few seconds; held still, it is caught mid-wink.
  if (mood === 'cheeky') {
    const into = ((t % WINK_S) + WINK_S) % WINK_S;
    base.wink = reducedMotion ? 1 : smooth(into / 0.12) * smooth((1.0 - into) / 0.16);
  }
  const ctx: Omit<StateContext, 'rest'> = {
    seed, time, t, stateAge: input.stateAge, mood, reducedMotion,
    live: reducedMotion ? 0 : 1,
    // While it attends to a target the body holds its aim: idle sway of the turn settles to a trace.
    sway: 1 - 0.7 * weight,
    wave: (period, phase = 0) => (reducedMotion ? 0 : Math.sin((TAU * t) / period + phase)),
    base,
  };
  const pose = laid(base, stateDefinition(state).pose({ ...ctx, rest: (pace = 1) => rest(ctx, pace) }));

  if (given && weight > 0) {
    // A look target wins over idle wander. The body turns to face it: the resting
    // three-quarter turn gives way (so a target on either side turns the front that
    // way) and the eyes add a modest share on top. Reduced motion keeps the body
    // still, so the eyes alone use their full (still small) range. Happy arcs stay put.
    const share = reducedMotion ? 1 : LOOK_EYES;
    const follow = weight * (1 - pose.eyes.arc);
    pose.gazeX = mix(pose.gazeX, given[0] * share, follow);
    pose.gazeY = mix(pose.gazeY, given[1] * share, follow);
    if (!reducedMotion) {
      // Positive yaw turns the front to the right, positive pitch tips it up.
      pose.yaw += weight * (given[0] * LOOK_YAW - BASE_YAW);
      pose.pitch += weight * (-given[1] * LOOK_PITCH - BASE_PITCH / 2);
    }
  }
  if (view && Number.isFinite(view.yaw) && Number.isFinite(view.pitch)) {
    pose.yaw += view.yaw;
    pose.pitch += view.pitch;
  }
  return pose;
}
