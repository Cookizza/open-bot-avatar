import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createAnimator } from '../src/animator.ts';
import { parseHex, toOklch, type Rgb } from '../src/color.ts';
import { bodyScale, faceDecals, markParts, ribbonPieces, ribbonReach } from '../src/effects.ts';
import { examples, getExample } from '../src/examples.ts';
import { DONE_CYCLE_S, DONE_TURN_S, MOODS, REACTION_SECONDS, STATES, blendPoses, computePose, hashString, resolveLook } from '../src/motion.ts';

const TAU = 2 * Math.PI;
import { BANG, DOTS, type AvatarMark } from '../src/marks.ts';
import { MOOD_MS } from '../src/mood.ts';
import { isInside } from '../src/path.ts';
import { avatarExtent, avatarFrame, preparedVolume, renderAvatarSvg, ribbonRims, ribbonsFollow, sceneFrame, type AvatarFrame, type FrameShape } from '../src/render.ts';
import { analyzeBody } from '../src/validate.ts';
import { edgeDistance } from '../src/volume.ts';
import type { AvatarDefinition, RenderOptions } from '../src/types.ts';

const mug = getExample('mug')!;
/** The starters and every avatar in the repo's gallery. */
const everyone: AvatarDefinition[] = [
  ...examples,
  ...(existsSync('gallery') ? readdirSync('gallery') : [])
    .filter((f) => f.endsWith('.json') && f !== 'colors.json')
    .map((f) => JSON.parse(readFileSync(`gallery/${f}`, 'utf8')) as AvatarDefinition),
];
const eyesOf = (frame: AvatarFrame) => frame.shapes.flatMap((s) => (s.kind === 'eye' ? [s.mark] : []));
const kinds = (frame: AvatarFrame, test: (s: FrameShape) => boolean) => frame.shapes.filter(test);
const isMark = (s: FrameShape) => s.kind === 'slice' && s.key.startsWith('mark-');
const isBody = (s: FrameShape) => s.kind === 'slice' && !s.key.startsWith('mark-');
const numbers = (d: string) => (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);

describe('state and mood', () => {
  it('lists the six states and the moods, and still reads the single option that came before them', () => {
    expect(STATES.slice(0, 6)).toEqual(['idle', 'thinking', 'working', 'waiting', 'blocked', 'done']);
    expect(STATES).toHaveLength(18);
    expect(MOODS).toContain('happy');
    expect(resolveLook({})).toEqual({ state: 'idle', mood: 'neutral' });
    expect(resolveLook({ motion: 'thinking' })).toEqual({ state: 'thinking', mood: 'neutral' });
    expect(resolveLook({ motion: 'happy' })).toEqual({ state: 'idle', mood: 'happy' });
    expect(resolveLook({ motion: 'thinking', state: 'working', mood: 'happy' })).toEqual({ state: 'working', mood: 'happy' });
    expect(resolveLook({ mood: 'sad' })).toEqual({ state: 'idle', mood: 'sad' });
    expect(resolveLook({ mood: 'grumpy' })).toEqual({ state: 'idle', mood: 'neutral' });
    expect(resolveLook({ state: 'nope', mood: 7 })).toEqual({ state: 'idle', mood: 'neutral' });
  });

  it('draws the old motions exactly as the state and mood they mean', () => {
    for (const d of examples) {
      for (const time of [0, 0.7, 2.3]) {
        expect(renderAvatarSvg(d, { motion: 'happy', time })).toBe(renderAvatarSvg(d, { state: 'idle', mood: 'happy', time }));
        expect(renderAvatarSvg(d, { motion: 'idle', time })).toBe(renderAvatarSvg(d, { time }));
        expect(renderAvatarSvg(d, { motion: 'thinking', time })).toBe(renderAvatarSvg(d, { state: 'thinking', time }));
      }
    }
  });

  it('keeps a mood on any state: a happy bot has its arcs while it works, waits and finishes', () => {
    for (const state of ['idle', 'working', 'waiting', 'done'] as const) {
      const marks = eyesOf(avatarFrame(mug, { state, mood: 'happy', time: 1.1, stateAge: DONE_TURN_S + 1 }));
      expect(marks.length).toBe(2);
      expect(marks.every((m) => m.shape === 'arc')).toBe(true);
    }
  });
});

describe('eyes', () => {
  it('are the plain pill and the plain arc at rest, and an outline in between', () => {
    const at = (t: number) => eyesOf(avatarFrame(mug, { mood: 'happy', time: 1.1, motionBlend: { from: { state: 'idle', mood: 'neutral' }, t } }));
    expect(eyesOf(avatarFrame(mug, { time: 1.1 })).every((m) => m.shape === 'pill')).toBe(true);
    expect(at(1).every((m) => m.shape === 'arc')).toBe(true);
    for (const t of [0.1, 0.5, 0.9]) expect(at(t).every((m) => m.shape === 'path')).toBe(true);
  });

  it('morph without a jump: the outline starts at the pill and each step moves a little', () => {
    const outline = (t: number) => {
      const mark = eyesOf(avatarFrame(mug, { mood: 'happy', reducedMotion: true, motionBlend: { from: { state: 'idle' }, t } }))[0];
      return mark.shape === 'path' ? numbers(mark.d) : [];
    };
    const pill = eyesOf(avatarFrame(mug, { reducedMotion: true }))[0];
    if (pill.shape !== 'pill') throw new Error('expected a pill');
    const start = outline(0.001);
    const xs = start.filter((_, i) => i % 2 === 0), ys = start.filter((_, i) => i % 2 === 1);
    expect(Math.min(...xs)).toBeCloseTo(pill.x, 1);
    expect(Math.max(...xs)).toBeCloseTo(pill.x + pill.width, 1);
    expect(Math.min(...ys)).toBeCloseTo(pill.y, 1);
    expect(Math.max(...ys)).toBeCloseTo(pill.y + pill.height, 1);
    let last = start;
    for (let t = 0.05; t < 1; t += 0.05) {
      const next = outline(t);
      expect(next.length).toBe(last.length);
      const step = Math.max(...next.map((v, i) => Math.abs(v - last[i])));
      expect(step).toBeLessThan(1.2);
      last = next;
    }
  });

  it('stay inside the body for every mood, state and look direction, on every starter and gallery avatar', () => {
    const looks = [undefined, { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: 1 }, { x: 0, y: -1 }, { x: 1, y: 1 }, { x: -1, y: -1 }];
    expect(everyone.length).toBeGreaterThan(examples.length);
    for (const d of everyone) {
      const { polys } = analyzeBody(preparedVolume(d).def.body.path);
      for (const mood of MOODS) {
        // Two states cover the shapes: the pill (or the arc), and the slit.
        for (const state of ['idle', 'waiting'] as const) {
          for (const gaze of looks) {
            for (const time of [0.9]) {
              // Seen square on, so face-plane coordinates are the body's own.
              const options: RenderOptions = { state, mood, gaze, time, motionBlend: { from: { state: state === 'idle' ? 'waiting' : 'idle', mood: 'happy' }, t: 0.5 } };
              for (const frame of [avatarFrame(d, { state, mood, gaze, time }), avatarFrame(d, options)]) {
                let outside = 0;
                for (const mark of eyesOf(frame)) {
                  const pts = mark.shape === 'pill'
                    ? [mark.x, mark.y, mark.x + mark.width, mark.y + mark.height, mark.x + mark.width / 2, mark.y + mark.height / 2]
                    : mark.shape === 'path' ? numbers(mark.d) : [];
                  // An outline's numbers are a start point, then a control point and a midpoint per step:
                  // the control points are the outline itself, and the curve lies inside their hull.
                  const step = mark.shape === 'path' ? 4 : 2;
                  for (let i = mark.shape === 'path' ? 2 : 0; i < pts.length; i += step) {
                    // The pill's corners are rounded off; test them a little inside.
                    const inset = mark.shape === 'pill' && i < 4 ? (i === 0 ? 1 : -1) * 0.6 : 0;
                    if (!isInside(polys, pts[i] + inset, pts[i + 1] + inset)) outside++;
                  }
                }
                expect(outside, `${d.id} ${state} ${mood} ${JSON.stringify(gaze)} ${time}`).toBe(0);
              }
            }
          }
        }
      }
    }
  }, 30_000);

  it('flatten to parallel slits while waiting, unless the bot is happy', () => {
    const marks = eyesOf(avatarFrame(mug, { state: 'waiting', reducedMotion: true }));
    const boxes = marks.map((mark) => {
      if (mark.shape !== 'path') throw new Error('expected an outline');
      const n = numbers(mark.d);
      const xs = n.filter((_, i) => i % 2 === 0), ys = n.filter((_, i) => i % 2 === 1);
      // The slope of the slit: where its left end and its right end sit.
      const left = ys[xs.indexOf(Math.min(...xs))], right = ys[xs.indexOf(Math.max(...xs))];
      return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys), slope: right - left };
    });
    expect(boxes.length).toBe(2);
    for (const b of boxes) expect(b.w).toBeGreaterThan(2 * b.h);
    expect(boxes[0].slope).toBeGreaterThan(0.2);
    expect(boxes[1].slope).toBeCloseTo(boxes[0].slope, 1);
    expect(eyesOf(avatarFrame(mug, { state: 'waiting', mood: 'happy', reducedMotion: true })).every((m) => m.shape === 'arc')).toBe(true);
  });
});

describe('marks', () => {
  it('replace the body: three dots while thinking, an exclamation mark while blocked', () => {
    for (const d of examples) {
      const thinking = avatarFrame(d, { state: 'thinking', time: 0.8 });
      expect(kinds(thinking, isMark).length).toBe(3);
      expect(kinds(thinking, isBody).length).toBe(0);
      expect(eyesOf(thinking).length).toBe(0);
      const blocked = avatarFrame(d, { state: 'blocked', time: 0.8 });
      expect(kinds(blocked, isMark).length).toBe(2);
      expect(kinds(blocked, isBody).length).toBe(0);
      // Every mark's path is listed once, under an id of its own.
      for (const s of [...thinking.shapes, ...blocked.shapes]) {
        if (s.kind === 'slice') expect([...thinking.paths, ...blocked.paths].some((p) => p.id === s.path)).toBe(true);
      }
    }
  });

  it('are named by the pose: one for a state, both part way between two, in the order of their ids', () => {
    const base = { seed: 7, time: 1, reducedMotion: false };
    const ids = (state: 'idle' | 'thinking' | 'blocked', from?: 'thinking' | 'blocked') =>
      computePose({ ...base, state, blend: from && { from: { state: from }, t: 0.5 } }).marks.map((m) => [m.mark.id, m.weight]);
    expect(ids('idle')).toEqual([]);
    expect(ids('thinking')).toEqual([['dots', 1]]);
    expect(ids('blocked')).toEqual([['bang', 1]]);
    expect(ids('blocked', 'thinking')).toEqual([['bang', 0.5], ['dots', 0.5]]);
    expect(ids('thinking', 'blocked')).toEqual([['bang', 0.5], ['dots', 0.5]]);
    // A mark that has gone is left out, so a blend ends on exactly the pose it was heading for.
    const thinking = computePose({ ...base, state: 'thinking' }), blocked = computePose({ ...base, state: 'blocked' });
    expect(blendPoses(thinking, blocked, 1).marks).toEqual(blocked.marks);
    expect(blendPoses(thinking, blocked, 0).marks).toEqual(thinking.marks);
  });

  it('are values: a mark of any shape is placed and grown like the built-in ones', () => {
    const bounds = { minX: 10, minY: 20, maxX: 90, maxY: 80 };
    const square: AvatarMark = {
      id: 'square',
      parts: ({ unit }) => [{ shape: 'square', d: 'M-1 -1H1V1H-1Z', box: { x: -1, y: -1, w: 2, h: 2 }, x: unit / 10, y: -unit / 5, turn: 0, scale: 2 }],
    };
    // The unit is the body's smaller side (60 here); offsets are measured from the body's centre.
    expect(markParts(bounds, [{ mark: square, weight: 1 }], 1, 0, true)).toEqual([
      { shape: 'square', d: 'M-1 -1H1V1H-1Z', box: { x: -1, y: -1, w: 2, h: 2 }, x: 56, y: 38, turn: 0, scale: 2 },
    ]);
    // Not yet grown while the body is still mostly there; offsets and scale grow in together.
    expect(markParts(bounds, [{ mark: square, weight: 0.4 }], 1, 0, true)).toEqual([]);
    const [half] = markParts(bounds, [{ mark: square, weight: 0.725 }], 1, 0, true);
    expect(half.scale).toBeCloseTo(1);
    expect(half.x).toBeCloseTo(53);
    expect(half.y).toBeCloseTo(44);
    // The body gives way to all of its marks together.
    expect(bodyScale([])).toBe(1);
    expect(bodyScale([{ mark: square, weight: 1 }])).toBe(0);
    expect(bodyScale([{ mark: BANG, weight: 0.2 }, { mark: DOTS, weight: 0.2 }])).toBe(bodyScale([{ mark: square, weight: 0.4 }]));
  });

  it('grow in as the body shrinks away, and something is on screen all the way', () => {
    for (let t = 0; t <= 1.0001; t += 0.05) {
      const frame = avatarFrame(mug, { state: 'blocked', time: 1, motionBlend: { from: { state: 'idle' }, t } });
      expect(frame.shapes.length).toBeGreaterThan(0);
      if (t < 0.3) expect(kinds(frame, isMark).length).toBe(0);
      if (t > 0.7) expect(kinds(frame, isBody).length).toBe(0);
    }
    const early = avatarFrame(mug, { state: 'blocked', time: 1, motionBlend: { from: { state: 'idle' }, t: 0.3 } });
    const full = avatarFrame(mug, { time: 1 });
    const scale = (f: AvatarFrame) => Math.abs((kinds(f, isBody)[0] as { matrix: number[] }).matrix[3]);
    expect(scale(early)).toBeLessThan(scale(full));
  });

  it('hold still under reduced motion and move otherwise', () => {
    const still = (time: number) => JSON.stringify(avatarFrame(mug, { state: 'thinking', time, reducedMotion: true }).shapes);
    expect(still(0.2)).toBe(still(1.4));
    const live = (time: number) => JSON.stringify(avatarFrame(mug, { state: 'thinking', time }).shapes);
    expect(live(0.2)).not.toBe(live(0.5));
  });

  it('show in the scene too, in the front overlay, with the body hidden', () => {
    const frame = sceneFrame(mug, { state: 'blocked', time: 0.4 });
    expect(frame.body).toBe(0);
    expect((frame.front.match(/<path /g) ?? []).length).toBe(2);
    expect(frame.back).toBe('');
    expect(sceneFrame(mug, { time: 0.4 }).front).toBe('');
    expect(frame.front).not.toMatch(/NaN|undefined|Infinity/);
  });
});

describe('ribbons', () => {
  const ribbons = (frame: AvatarFrame) => frame.shapes.flatMap((s) => (s.kind === 'ribbon' ? [s] : []));

  it('sweep round a working bot every few seconds, behind the body and in front of it', () => {
    // Over half a minute of working: when the band is out.
    const pose = (age: number) => computePose({ seed: hashString(mug.id), time: age, reducedMotion: false, state: 'working', stateAge: age });
    const out: number[] = [];
    for (let age = 0; age < 30; age += 0.02) if (pose(age).ribbons > 0) out.push(age);
    const starts = out.filter((age, i) => i === 0 || age - out[i - 1] > 0.03);
    const ends = out.filter((age, i) => i === out.length - 1 || out[i + 1] - age > 0.03);
    // The first sweep comes 1.2 to 2.4 seconds in, then one every six to nine seconds, each over in a second and a half.
    expect(starts[0]).toBeGreaterThan(1.1);
    expect(starts[0]).toBeLessThan(2.5);
    expect(starts.length).toBeGreaterThanOrEqual(4);
    starts.slice(1).forEach((start, i) => {
      expect(start - starts[i]).toBeGreaterThan(5.9);
      expect(start - starts[i]).toBeLessThan(9.1);
    });
    starts.forEach((start, i) => expect(ends[i] - start).toBeLessThan(1.55));

    // During a sweep the band passes behind the body and in front of it, painted in that order.
    let front = 0, back = 0;
    for (let i = 0; i < 20; i++) {
      const age = starts[0] + 0.05 + i * 0.05;
      const frame = avatarFrame(mug, { state: 'working', time: age, stateAge: age });
      const all = ribbons(frame);
      expect(all.length).toBeGreaterThan(0);
      front += all.filter((r) => r.front).length;
      back += all.filter((r) => !r.front).length;
      const body = frame.shapes.flatMap((s, at) => (s.kind === 'ribbon' ? [] : [at]));
      const first = body[0], lastBody = body[body.length - 1];
      frame.shapes.forEach((s, at) => {
        if (s.kind === 'ribbon') expect(s.front ? at > lastBody : at < first).toBe(true);
      });
    }
    expect(front).toBeGreaterThan(0);
    expect(back).toBeGreaterThan(0);
    // Between sweeps, at rest, in any other state at rest and under reduced motion there are none.
    expect(ribbons(avatarFrame(mug, { state: 'working', time: 0.5, stateAge: 0.5 })).length).toBe(0);
    for (const state of ['idle', 'thinking', 'waiting', 'blocked', 'done'] as const) expect(ribbons(avatarFrame(mug, { state, time: 1, stateAge: DONE_TURN_S + 0.5 })).length).toBe(0);
    const during = starts[0] + 0.6;
    expect(ribbons(avatarFrame(mug, { state: 'working', time: during, stateAge: during, reducedMotion: true })).length).toBe(0);
  });

  it('are steps along a ramp of the body\'s own color, each running further from it along its length', () => {
    const gap = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
    const rgb = (hex: string) => parseHex(hex) as Rgb;
    for (const color of ['#1f7cf2', '#ff6a1a', '#f8a01c', '#f2384b', '#a8693f', '#7a7a7a', '#f4f4f4', '#151515']) {
      const body = toOklch(rgb(color));
      for (let i = 0; i < 16; i++) {
        const shapes = ribbons(avatarFrame(mug, { state: 'done', time: i * 0.17, stateAge: 0.6 + i * 0.12, color }));
        for (const r of shapes) {
          const stops = r.gradient.stops.map((c) => toOklch(rgb(c)));
          expect(r.gradient.stops[1]).toBe(r.fill);
          for (const [light, chroma, hue] of stops) {
            // On a colorful body vivid (a little paler at the lightest tips); on a white, gray or
            // black one grays with a hint of tint. Either way well apart from the body in
            // lightness (their hues are close to its own).
            if (body[1] > 0.04) expect(chroma).toBeGreaterThan(0.055);
            else expect(chroma).toBeLessThan(0.035);
            expect(Math.abs(light - body[0])).toBeGreaterThan(0.085);
            // Within reach of a colorful body's hue.
            if (body[1] > 0.04) expect(gap(hue, body[2])).toBeLessThan(110);
          }
          // Along a piece the colour moves steadily away from the body's lightness, tail to head (hex
          // rounding aside, where the run reaches its lightest or darkest).
          const away = stops.map(([light]) => Math.abs(light - body[0]));
          expect(away[1]).toBeGreaterThanOrEqual(away[0] - 3e-3);
          expect(away[2]).toBeGreaterThanOrEqual(away[1] - 3e-3);
        }
        // Where one piece of a ribbon meets the next (in front of the body or behind it), the
        // colour carries straight on: no step in colour where a ribbon passes behind the body.
        const ordered = [...shapes].sort((x, y) => Number(x.key.split('-')[1]) - Number(y.key.split('-')[1]));
        for (let k = 1; k < ordered.length; k++) {
          const p = ordered[k - 1].gradient, n = ordered[k].gradient;
          if (Math.hypot(p.x2 - n.x1, p.y2 - n.y1) < 1e-6) expect(n.stops[0]).toBe(p.stops[2]);
        }
      }
    }
  });

  it('stay where they are while the body hops and rolls', () => {
    // Inside the frame's root motion a ribbon's matrix undoes it, so on screen it has not moved.
    const frame = avatarFrame(mug, { state: 'working', time: 0.9 });
    const [a, b, c, d, e, f] = frame.root;
    for (const r of ribbons(frame)) {
      const m = r.matrix;
      const on = [a * m[0] + c * m[1], b * m[0] + d * m[1], a * m[2] + c * m[3], b * m[2] + d * m[3], a * m[4] + c * m[5] + e, b * m[4] + d * m[5] + f];
      [1, 0, 0, 1, 0, 0].forEach((v, i) => expect(on[i]).toBeCloseTo(v, 6));
    }
  });

  it('stay within the reach the canvas allows for, on every avatar', () => {
    for (const d of everyone) {
      const b = preparedVolume(d).vol.bounds;
      const rims = ribbonRims(analyzeBody(d.body.path).polys, b);
      const extent = avatarExtent(d);
      for (let i = 0; i < 40; i++) {
        const rim = i % 2 ? rims.cage : rims.work;
        const { radius, band } = ribbonReach(rim.max);
        for (const piece of ribbonPieces(b, 1, hashString(d.id), i * 0.21, i * 0.6, i % 2, rim)) {
          expect(piece.box.x).toBeGreaterThanOrEqual(extent.x);
          expect(piece.box.y).toBeGreaterThanOrEqual(extent.y);
          expect(piece.box.x + piece.box.w).toBeLessThanOrEqual(extent.x + extent.size);
          expect(piece.box.y + piece.box.h).toBeLessThanOrEqual(extent.y + extent.size);
          expect(Math.max(piece.box.w, piece.box.h)).toBeLessThanOrEqual(2 * (radius + band));
        }
      }
    }
  });

  it('ride hoops that hug each avatar\'s outline, and pass behind it only outside it', () => {
    expect(everyone.length).toBeGreaterThan(20);
    for (const d of everyone) {
      const b = preparedVolume(d).vol.bounds;
      const { polys } = analyzeBody(d.body.path);
      const seed = hashString(d.id);
      const rims = ribbonRims(polys, b);
      let nearest = Infinity;
      const far = { work: 0, cage: 0 };
      for (const [state, from, to] of [['done', 0.3, DONE_TURN_S], ['working', 0, 9]] as const) {
        for (let t = from; t <= to; t += 0.05) {
          const pose = computePose({ seed, time: t, reducedMotion: false, state, stateAge: t });
          const which = pose.cage >= 0.5 ? 'cage' : 'work', rim = ribbonsFollow(rims[which], pose, b);
          const pieces = ribbonPieces(b, pose.ribbons, seed, t, pose.sweep, pose.cage, rim);
          // The body as it is posed this frame (leaning, lifted, stretched): the ribbons stay put.
          const [m0, m1, m2, m3, m4, m5] = avatarFrame(d, { state, time: t, stateAge: t }).root;
          const posed = polys.map((poly) => poly.map(([x, y]) => [m0 * x + m2 * y + m4, m1 * x + m3 * y + m5] as [number, number]));
          for (let k = 1; k < pieces.length; k++) {
            const [p, n] = [pieces[k - 1], pieces[k]];
            if (p.ribbon !== n.ribbon || p.front === n.front) continue;
            // Where a ribbon passes from one layer to the other, its centre is clear of the body...
            const [x, y] = n.from;
            expect(isInside(posed, x, y)).toBe(false);
            nearest = Math.min(nearest, edgeDistance(posed, x, y));
          }
          for (const q of pieces) far[which] = Math.max(far[which], Math.hypot(q.to[0] - rim.cx, q.to[1] - rim.cy));
        }
      }
      // ...but only just: the innermost ribbons pass close by the outline, on every avatar.
      if (Number.isFinite(nearest)) expect(nearest).toBeLessThan(10);
      for (const which of ['work', 'cage'] as const) {
        const { radius, band } = ribbonReach(rims[which].max);
        expect(far[which]).toBeLessThanOrEqual(radius + band);
      }
    }
  }, 30_000);

  it('move smoothly from frame to frame, drawing in included: no stroke jumps', () => {
    const b = preparedVolume(mug).vol.bounds;
    const seed = hashString(mug.id);
    const { radius } = ribbonReach();
    for (const [state, from, to] of [['done', 0.3, DONE_TURN_S], ['working', 0, 12]] as const) {
      let last = new Map<number, [number, number]>(), sweep = 0, worst = 0;
      for (let t = from; t <= to; t += 1 / 60) {
        const pose = computePose({ seed, time: t, reducedMotion: false, state, stateAge: t });
        const heads = new Map<number, [number, number]>();
        for (const p of ribbonPieces(b, pose.ribbons, seed, t, pose.sweep, pose.cage)) if (p.along[1] === 1) heads.set(p.ribbon, p.to);
        // At most as far as the turn carried it this frame round the widest hoop, plus its own drift.
        const allowed = Math.abs(pose.sweep - sweep) * radius + 1.5;
        for (const [id, [x, y]] of heads) {
          const before = last.get(id);
          if (before) worst = Math.max(worst, Math.hypot(x - before[0], y - before[1]) / allowed);
        }
        last = heads;
        sweep = pose.sweep;
      }
      expect(worst).toBeLessThan(1);
    }
  });

  it('draw out and back in with their presence', () => {
    const b = preparedVolume(mug).vol.bounds;
    expect(ribbonPieces(b, 0, 3, 1)).toEqual([]);
    // Placed by how far a turn has carried them: with no sweep there is nothing to draw yet.
    expect(ribbonPieces(b, 1, 3, 1, 0)).toEqual([]);
    const area = (k: number, sweep = 4, cage = 0) => ribbonPieces(b, k, 3, 1, sweep, cage).reduce((n, p) => n + p.box.w * p.box.h, 0);
    expect(area(0.3)).toBeLessThan(area(1));
    // A celebration has three ribbons on each of three crossing hoops. A sweep carries them all further round.
    const lanes = (cage: number) => [...new Set(ribbonPieces(b, 1, 3, 1, 12, cage).map((p) => p.ribbon))].sort((x, y) => x - y);
    // A working turn: three to five ribbons on one hoop.
    const working = lanes(0);
    expect(working.length).toBeGreaterThanOrEqual(3);
    expect(working.length).toBeLessThanOrEqual(5);
    expect(working).toEqual(working.map((_, i) => i));
    expect(lanes(1)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // A second and a half into each: a celebration's turn has gone much further by then.
    expect(area(1, 22, 1)).toBeGreaterThan(area(1, 6));
    // Drawing in keeps the layout: fewer, shorter ribbons in the same places, never a jump to another layout.
    const layout = (k: number) => ribbonPieces(b, k, 3, 1, 30, 1).map((p) => p.ribbon);
    expect(new Set(layout(0.3))).toEqual(new Set(layout(1)));
    expect(ribbonPieces(b, 1, 3, 1, 2.5)).not.toEqual(ribbonPieces(b, 1, 3, 1, 2));
    // Turning the other way, they go round the other way.
    expect(ribbonPieces(b, 1, 3, 1, -2)).not.toEqual(ribbonPieces(b, 1, 3, 1, 2));
  });
});

describe('done', () => {
  const base = { seed: 5, time: 4, reducedMotion: false, state: 'done' as const };
  const resting = computePose({ ...base, stateAge: DONE_TURN_S + 1 });

  it('celebrates as it begins: a few turns with more ribbons than a working bot has, then a rest', () => {
    expect(resting.ribbons).toBe(0);
    expect(computePose({ ...base, stateAge: DONE_CYCLE_S - 0.01 })).toEqual(computePose({ ...base, stateAge: DONE_TURN_S }));
    // Without an age it is at rest.
    expect(computePose(base)).toEqual(resting);
    const mid = computePose({ ...base, stateAge: DONE_TURN_S / 2 });
    expect(mid.ribbons).toBe(1);
    expect(mid.cage).toBe(1);
    expect(mid.lift).toBeLessThan(resting.lift);
    // The body faces every way in turn, and ends where it rests.
    let turned = 0, last = 0;
    for (let u = 0; u <= 1.0001; u += 0.002) {
      const yaw = computePose({ ...base, stateAge: Math.min(u, 0.999999) * DONE_TURN_S }).yaw - resting.yaw;
      turned += Math.atan2(Math.sin(yaw - last), Math.cos(yaw - last));
      last = yaw;
    }
    expect(turned / (2 * Math.PI)).toBeCloseTo(3, 1);
    // It winds up the other way first.
    expect(computePose({ ...base, stateAge: 0.15 }).yaw).toBeLessThan(resting.yaw);
  });

  it('celebrates again after a rest, the other way round, at a pace of its own', () => {
    // When the second celebration starts (to the millisecond): each avatar's cycle is DONE_CYCLE_S or up to 15% longer.
    const again = (seed: number) => {
      for (let age = DONE_TURN_S; age < 2 * DONE_CYCLE_S; age += 0.001) if (computePose({ ...base, seed, stateAge: age }).ribbons > 0) return age;
      return NaN;
    };
    const cycle = again(5);
    expect(cycle).toBeGreaterThanOrEqual(DONE_CYCLE_S);
    expect(cycle).toBeLessThan(DONE_CYCLE_S * 1.16);
    const first = computePose({ ...base, stateAge: 1 }).yaw - resting.yaw;
    const second = computePose({ ...base, stateAge: cycle + 1 }).yaw - resting.yaw;
    // A millisecond of the turn is a hundredth of a radian at full speed.
    expect(second).toBeCloseTo(-first, 1);
    expect(Math.abs(again(6) - cycle)).toBeGreaterThan(0.05);
  });

  it('never unwinds: the body stays the short way round from rest, the ribbons go on round with it', () => {
    let last = 0;
    for (let u = 0.01; u < 1; u += 0.01) {
      const p = computePose({ ...base, stateAge: u * DONE_TURN_S });
      expect(Math.abs(p.yaw - resting.yaw)).toBeLessThanOrEqual(Math.PI + 1e-9);
      // The sweep is not wrapped: past the wind-up it only grows, to three times the body's turns.
      if (u > 0.2) expect(p.sweep).toBeGreaterThanOrEqual(last);
      last = p.sweep;
    }
    expect(last).toBeGreaterThan(8 * TAU);
    // Leaving the state mid-celebration, the ribbons fade where they are instead of winding back.
    const mid = computePose({ ...base, stateAge: DONE_TURN_S / 2 });
    const away = blendPoses(mid, computePose({ ...base, state: 'idle', stateAge: 0 }), 0.5);
    expect(away.sweep).toBe(mid.sweep);
    // Neither angle wraps while the state is still easing in.
    for (let age = 0; age < MOOD_MS / 1000; age += 0.01) {
      const p = computePose({ ...base, stateAge: age });
      expect(Math.abs(p.yaw - resting.yaw)).toBeLessThan(3);
      expect(Math.abs(p.sweep)).toBeLessThan(3);
    }
  });

  it('does not celebrate under reduced motion', () => {
    expect(computePose({ ...base, reducedMotion: true, stateAge: 1 })).toEqual(computePose({ ...base, reducedMotion: true }));
    expect(computePose({ ...base, reducedMotion: true, stateAge: 1 }).ribbons).toBe(0);
  });
});

describe('animator states', () => {
  const step = (a: ReturnType<typeof createAnimator>, now: number, state: RenderOptions['state'], mood: RenderOptions['mood'] = 'neutral') =>
    a.step({ now, state, mood, target: null, reducedMotion: false });

  it('counts a state from when it began, through a change of mood', () => {
    const a = createAnimator();
    // An avatar that mounts in a state starts it at rest: a done bot has just finished celebrating.
    expect(step(a, 0, 'done').stateAge).toBe(DONE_TURN_S);
    expect(step(a, 100, 'working').stateAge).toBe(0);
    expect(step(a, 600, 'working').stateAge).toBeCloseTo(0.5, 9);
    expect(step(a, 700, 'working', 'happy').stateAge).toBeCloseTo(0.6, 9);
    expect(step(a, 800, 'done', 'happy').stateAge).toBe(0);
  });

  it('eases in from the state and mood on screen, with the age that state had', () => {
    const a = createAnimator();
    step(a, 0, 'idle');
    step(a, 1000, 'done');
    const change = step(a, 1300, 'idle', 'happy');
    expect(change.motionBlend).toEqual({ from: { state: 'done', mood: 'neutral', age: 0.3, blend: { from: { state: 'idle', mood: 'neutral', age: expect.any(Number) }, t: expect.any(Number) } }, t: 0 });
  });

  it('leaves done without a jump, whenever it is left', () => {
    // A bot mounted in done, left at many different moments: the pose on the way out moves a little each frame.
    for (let leave = 200; leave < 12000; leave += 370) {
      const a = createAnimator();
      let last: number | null = null;
      for (let now = 0; now < leave + 600; now += 16) {
        const state = now < leave ? 'done' : 'idle';
        const s = step(a, now, state);
        const pose = computePose({ seed: 5, time: now / 1000, reducedMotion: false, state, stateAge: s.stateAge, blend: s.motionBlend });
        if (last !== null) expect(Math.abs(Math.atan2(Math.sin(pose.yaw - last), Math.cos(pose.yaw - last))), `left at ${leave}, now ${now}`).toBeLessThan(0.3);
        last = pose.yaw;
      }
    }
  });

  it('turns without a jump when the mood changes mid-turn', () => {
    const a = createAnimator();
    step(a, 0, 'idle');
    let last: number | null = null;
    for (let now = 100; now < 3800; now += 16) {
      const mood = now < 900 || (now > 1500 && now < 2300) ? 'neutral' : 'happy';
      const s = step(a, now, 'done', mood);
      const yaw = computePose({ seed: 5, time: now / 1000, reducedMotion: false, state: 'done', mood, stateAge: s.stateAge, blend: s.motionBlend }).yaw;
      // Compared as directions, so a full turn counts as no change.
      if (last !== null) expect(Math.abs(Math.atan2(Math.sin(yaw - last), Math.cos(yaw - last)))).toBeLessThan(0.25);
      last = yaw;
    }
  });
});

describe('helper states, reactions and moods', () => {
  const numbers = ['yaw', 'pitch', 'roll', 'lift', 'sx', 'sy', 'gazeX', 'gazeY', 'blink', 'squintL', 'squintR', 'tears', 'wide', 'uneven', 'wink', 'blush', 'sparkle', 'zzz'] as const;

  it('gives a finite, drawable pose for every state in every mood, moving and held still', () => {
    const def = examples[0];
    for (const state of STATES) for (const mood of MOODS) for (const reducedMotion of [false, true]) for (const time of [0, 0.37, 2.9, 11.3]) {
      const pose = computePose({ seed: 7, time, state, mood, stateAge: time, reducedMotion });
      for (const key of numbers) expect(Number.isFinite(pose[key]), `${state}/${mood}/${key}`).toBe(true);
      for (const v of Object.values(pose.eyes)) expect(v).toBeGreaterThanOrEqual(0);
      expect(pose.eyes.arc + pose.eyes.slit).toBeLessThanOrEqual(1.0001);
      expect(pose.sy).toBeGreaterThan(0.8);
      if (time === 0.37) expect(renderAvatarSvg(def, { state, mood, time, stateAge: time, reducedMotion })).not.toContain('NaN');
    }
  });

  it('plays a reaction once from when the state began, then rests as idle does', () => {
    for (const [state, seconds] of Object.entries(REACTION_SECONDS) as [keyof typeof REACTION_SECONDS, number][]) {
      const at = (stateAge: number | undefined, reducedMotion = false) => computePose({ seed: 3, time: 5, state, stateAge, reducedMotion });
      const idle = computePose({ seed: 3, time: 5, state: 'idle', reducedMotion: false });
      expect(at(seconds + 0.01)).toEqual(idle);
      expect(at(undefined)).toEqual(idle);
      expect(at(seconds / 3)).not.toEqual(idle);
      expect(at(seconds / 3, true)).toEqual(computePose({ seed: 3, time: 5, state: 'idle', reducedMotion: true }));
      // An avatar that mounts in a reaction does not play it.
      const first = createAnimator().step({ now: 0, state, mood: 'neutral', pointer: null, bounds: null } as never);
      expect(first.stateAge).toBeGreaterThanOrEqual(seconds);
    }
  });

  it('shapes the face by mood: stern, wide, uneven, blushing, sparkling, winking, heavy lidded', () => {
    const face = (mood: (typeof MOODS)[number]) => computePose({ seed: 1, time: 0, state: 'blocked', mood, reducedMotion: true });
    expect(face('determined').eyes.stern).toBeGreaterThan(0.5);
    expect(face('worried')).toMatchObject({ tears: 0 });
    expect(face('worried').eyes.sad).toBeGreaterThan(0.5);
    expect(face('excited').wide).toBeGreaterThan(0);
    expect(face('curious').uneven).toBeGreaterThan(0);
    expect(face('embarrassed').blush).toBe(1);
    expect(face('proud').sparkle).toBeGreaterThan(0);
    expect(face('cheeky').wink).toBe(1);
    expect(face('sleepy').eyes.heavy).toBe(1);
    expect(face('neutral')).toMatchObject({ wide: 0, uneven: 0, wink: 0, blush: 0, sparkle: 0, zzz: 0 });
    expect(computePose({ seed: 1, time: 0, state: 'sleeping', mood: 'sad', reducedMotion: false })).toMatchObject({ zzz: 1, tears: 0 });
  });

  it('draws the decals each mood asks for, and none for a plain face', () => {
    const eyes = [{ x: 40, y: 50, dx: 0, dy: 0, w: 6, h: 12 }, { x: 60, y: 50, dx: 0, dy: 0, w: 6, h: 12 }];
    const none = { tears: 0, blush: 0, sparkle: 0, zzz: 0 };
    expect(faceDecals(eyes, none, 1, 0, false)).toEqual([]);
    expect(faceDecals(eyes, { ...none, blush: 1 }, 1, 0, false).map((d) => d.kind)).toEqual(['blush', 'blush']);
    expect(faceDecals(eyes, { ...none, zzz: 1 }, 1, 0, true).every((d) => d.kind === 'zee')).toBe(true);
    expect(faceDecals(eyes, { ...none, zzz: 1 }, 1, 0, true).length).toBeGreaterThan(0);
    expect(faceDecals(eyes, { ...none, sparkle: 1 }, 1, 0, true).length).toBe(4);
    for (const d of faceDecals(eyes, { tears: 1, blush: 1, sparkle: 1, zzz: 1 }, 5, 1.3, false)) expect(d.d).toMatch(/^M[-\d. ]+[QCL]/);
  });
});
