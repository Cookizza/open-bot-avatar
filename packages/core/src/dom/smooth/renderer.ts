/**
 * The smooth renderer: draws a body as one solid, softly lit surface with the eyes seated in it.
 * Every smooth avatar on the page shares one WebGL2 context (browsers allow only a handful), which
 * renders one avatar at a time into its own canvas; the 2D painter copies that image into the
 * avatar's canvas (see paint.ts), under the ribbons and marks it draws itself.
 *
 * It draws the same mesh as the fluffy body (see fluffy/mesh.ts), without the pile: one draw a
 * frame. Meshes are built once per shape and kept on the GPU while their avatars keep painting.
 */
import type { EyeMark, SurfaceEye, ViewBasis } from '../../render.ts';
import { requestFrame } from '../clock.ts';
import { invalidateMaterialCache } from '../paint.ts';
import { STEP, buildMesh, type IndexRange } from '../fluffy/mesh.ts';
import { halfDepth, type MaterialShape } from '../materials/shape.ts';
import { SOCKET_TILE, exposedHeight, socketKey, socketRegion, socketTile } from '../materials/socket.ts';
import { fragmentShader, vertexShader } from './shaders.ts';

/** The colors of a body and the eyes set into it (none for a state mark). */
export interface SmoothLook {
  /** Body color, any CSS color. */
  color: string;
  /** Eye color, any CSS color. */
  ink: string;
  /** Up to two eyes, left first. */
  eyes: SurfaceEye[];
}

/** A rendered body. It lasts until the next render: draw or copy it at once. */
export interface SmoothImage {
  /** The renderer's canvas, which may be larger than the image. */
  canvas: HTMLCanvasElement;
  /** The image's square in the canvas, pixels: `size` to the right of and below (x, y). */
  x: number;
  y: number;
  size: number;
  /** The square the image covers, viewBox units: `radius` to each side of (cx, cy). */
  cx: number;
  cy: number;
  radius: number;
}

/** Largest image, pixels a side. */
const MAX_PIXELS = 1024;
const MIN_PIXELS = 32;
/** Room around the body for the raised beads and the antialiased edge, viewBox units. */
const REACH = 2;
/** The eyes sit this far above their host's surface at most, viewBox units. */
const SOCKET_RISE = 0.8;
/** A view this close to the last one drawn, in pixels of surface movement, reuses its image. */
const SAME_VIEW = 0.1;
/** This many meshes always stay on the GPU; any more only while they were drawn within IDLE_MS. */
const KEPT_MESHES = 8;
const IDLE_MS = 2000;

/**
 * A small avatar is drawn from a mesh merged down to wider cells (see mergeMesh in mesh.ts): up to
 * this many pixels per viewBox unit, cells this many units wide. Above the last, the full mesh.
 */
const MESH_CELLS: readonly (readonly [scale: number, cell: number])[] = [[1.2, 3], [3.4, 2]];
/** From this many pixels per viewBox unit, the body is drawn from the triangles refined around the eyes. */
const FINE_SOCKETS = 1.92;

/** A part keeps this much of its edge fillet: less gives a flatter face and straighter sides. */
const FILLET = 0.45;
/** A round (revolved) part becomes a slab, which keeps more of its fillet so it doesn't turn into a puck. */
const ROUND_FILLET = 0.6;
/** Deepest slab a round part becomes, viewBox units: as deep as an inflated part may be. */
const SLAB_DEPTH = 30;

const squares = new WeakMap<MaterialShape, MaterialShape>();

/**
 * The shape with tighter edge fillets, so it reads as a slab with rounded edges, not a pillow or
 * a ball. The eyes then sit on the flat face, so their host depth is the face's.
 */
function squared(shape: MaterialShape): MaterialShape {
  if (!('parts' in shape)) return shape;
  let found = squares.get(shape);
  if (!found) {
    const parts = shape.parts.map((part) => {
      if (part.kind === 'inflate') return { ...part, rxy: part.rxy * FILLET, rz: part.rz * FILLET };
      const depth = Math.min(part.depth, SLAB_DEPTH);
      return { ...part, kind: 'inflate' as const, depth, rxy: Math.min(part.thickness, depth) * 0.45 * ROUND_FILLET, rz: depth * 0.425 * ROUND_FILLET };
    });
    const face = parts[shape.eyePart].depth / 2;
    found = { ...shape, parts, eyeZ: [face, face] };
    squares.set(shape, found);
  }
  return found;
}

/** A shape's surface on the GPU, in cells of one width. */
interface Surface {
  vertexArray: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  coarse: IndexRange;
  fine: IndexRange;
}

/** A shape on the GPU, and where it sits. */
interface Geometry {
  /** By the width of the mesh's cells, each built when the shape is first drawn at such a size. */
  surfaces: Map<number, Surface>;
  cx: number;
  cy: number;
  /** Half extents of the shape, for bending normals across its flat faces. */
  extent: [number, number, number];
  radius: number;
  usedAt: number;
}

type Rgb = [number, number, number];

function link(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const program = gl.createProgram()!;
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(kind)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'shader compilation failed');
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'shader linking failed');
  return program;
}

/** Reads any CSS color as RGB bytes. */
function colorReader(): (color: string) => Rgb {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const known = new Map<string, Rgb>();
  return (color) => {
    let rgb = known.get(color);
    if (!rgb) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000';
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      rgb = [r, g, b];
      if (known.size >= 64) known.clear();
      known.set(color, rgb);
    }
    return rgb;
  };
}

/**
 * How the surface is finished: 1 is a satin sheen, 0 a matte, grained surface like clay, and
 * 'drawn' a flat fill with a darker outline, like an illustration.
 */
export type Sheen = 0 | 1 | 'drawn';

/** The drawn finish's outline, viewBox units wide. */
const OUTLINE = 1.7;

type Renderer = (shape: MaterialShape, view: ViewBasis, look: SmoothLook, scale: number, sheen: Sheen) => SmoothImage | null;

/** Null without WebGL2. Throws if the shaders don't compile. */
function createRenderer(onContextRestored: () => void): Renderer | null {
  const canvas = document.createElement('canvas');
  // Square, and only ever grown (see below).
  canvas.width = canvas.height = MIN_PIXELS;
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, premultipliedAlpha: true, preserveDrawingBuffer: false });
  if (!gl) return null;
  // A lost context returns no image until the browser restores it; the avatar draws flat meanwhile.
  canvas.addEventListener('webglcontextlost', (event) => event.preventDefault());
  canvas.addEventListener('webglcontextrestored', onContextRestored);

  // Throws here, not on a later frame, if the shaders don't compile.
  const program = link(gl, vertexShader, fragmentShader);
  gl.useProgram(program);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const u = {
    view: uniform('view'), pivot: uniform('pivot'), extent: uniform('extent'), radius: uniform('radius'),
    sheen: uniform('sheen'), drawn: uniform('drawn'), edge: uniform('edge'), color: uniform('color'), ink: uniform('ink'), eyeRegion: uniform('eyeRegion[0]'), eyeSize: uniform('eyeSize[0]'),
  };
  gl.uniform1i(uniform('eyeField'), 0);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.enable(gl.SCISSOR_TEST);
  // The surface is closed: what faces away is behind what faces the viewer.
  gl.enable(gl.CULL_FACE);
  // The image's y runs down, which turns the mesh's winding around.
  gl.frontFace(gl.CW);

  // The one texture: the eyes' distance tiles, side by side.
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, 2 * SOCKET_TILE, SOCKET_TILE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

  // --- Meshes -------------------------------------------------------------------------------------

  const geometries = new Map<MaterialShape, Geometry>();
  let sweepPending = false;

  const buffer = (target: number, data: Float32Array | Uint32Array) => {
    const b = gl.createBuffer();
    gl.bindBuffer(target, b);
    gl.bufferData(target, data, gl.STATIC_DRAW);
    return b;
  };
  /** Position and normal per vertex. Sockets are only refined in a mesh drawn large enough to show them. */
  const surface = (shape: MaterialShape, cell: number): Surface => {
    const mesh = buildMesh(squared(shape), { cell, sockets: cell <= 2, roots: false });
    const vertexArray = gl.createVertexArray();
    gl.bindVertexArray(vertexArray);
    const vertices = buffer(gl.ARRAY_BUFFER, mesh.vertices);
    for (const location of [0, 1]) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 24, 12 * location);
    }
    const indices = buffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
    return { vertexArray, buffers: [vertices, indices], coarse: mesh.coarse, fine: mesh.fine };
  };

  /** Free the meshes that have not been drawn for a while, beyond the few most recent. */
  const sweep = () => {
    const now = performance.now();
    for (const [shape, geometry] of geometries) {
      if (geometries.size <= KEPT_MESHES) return;
      if (now - geometry.usedAt < IDLE_MS) continue;
      for (const { vertexArray, buffers } of geometry.surfaces.values()) {
        gl.deleteVertexArray(vertexArray);
        buffers.forEach((b) => gl.deleteBuffer(b));
      }
      geometries.delete(shape);
    }
    // Stills paint once: without another frame, nothing else would come back for theirs.
    if (!sweepPending) {
      sweepPending = true;
      setTimeout(() => {
        sweepPending = false;
        sweep();
      }, IDLE_MS);
    }
  };

  const geometryOf = (shape: MaterialShape): Geometry => {
    let geometry = geometries.get(shape);
    if (geometry) geometries.delete(shape);
    else {
      const b = shape.bounds, rx = (b.maxX - b.minX) / 2, ry = (b.maxY - b.minY) / 2, rz = halfDepth(squared(shape));
      geometry = {
        surfaces: new Map(), cx: b.minX + rx, cy: b.minY + ry, extent: [rx, ry, rz],
        radius: Math.ceil(Math.hypot(rx, ry, rz) + REACH), usedAt: 0,
      };
    }
    // Most recently drawn last.
    geometries.set(shape, geometry);
    geometry.usedAt = performance.now();
    if (geometries.size > KEPT_MESHES) sweep();
    return geometry;
  };

  const surfaceOf = (shape: MaterialShape, geometry: Geometry, cell: number): Surface => {
    let found = geometry.surfaces.get(cell);
    if (!found) geometry.surfaces.set(cell, (found = surface(shape, cell)));
    return found;
  };

  // --- Eyes ---------------------------------------------------------------------------------------

  const regions = new Float32Array(8), sizes = new Float32Array(4);
  const scratch = document.createElement('canvas');
  scratch.width = scratch.height = SOCKET_TILE;
  const scratchCtx = scratch.getContext('2d', { willReadFrequently: true })!;
  /** Distance tiles by contour: both eyes usually share one, and an avatar returns to the same few. */
  const tiles = new Map<string, Uint8Array<ArrayBuffer>>();
  const tileOf = (mark: EyeMark, key: string) => {
    let tile = tiles.get(key);
    if (!tile) {
      tile = socketTile(scratchCtx, mark);
      if (tiles.size >= 48) tiles.delete(tiles.keys().next().value!);
      tiles.set(key, tile);
    }
    return tile;
  };

  // --- What the canvas shows ----------------------------------------------------------------------

  const readColor = colorReader();
  const shown = {
    geometry: null as Geometry | null, view: null as ViewBasis | null, pixels: 0, sheen: -1 as Sheen | -1, color: '', ink: '',
    regions: new Float32Array(8), contours: ['', ''],
  };
  let resetQueued = false;
  const invalidateAfterTurn = () => {
    if (resetQueued) return;
    resetQueued = true;
    queueMicrotask(() => {
      resetQueued = false;
      shown.view = null;
    });
  };

  return (shape, view, look, scale, sheen) => {
    if (gl.isContextLost()) return null;
    const cell = MESH_CELLS.find(([upTo]) => scale <= upTo)?.[1] ?? STEP;
    const geometry = geometryOf(shape);
    const { cx, cy, radius } = geometry;
    const pixels = Math.min(MAX_PIXELS, Math.max(MIN_PIXELS, Math.ceil(2 * radius * scale)));
    // Avatars of different sizes take turns in the canvas: it only grows, since resizing it
    // allocates its buffers anew. Each image sits in the corner WebGL counts from, the lower left.
    if (canvas.width < pixels) canvas.width = canvas.height = pixels;
    const image = { canvas, x: 0, y: canvas.height - pixels, size: pixels, cx, cy, radius };

    // The sockets: where each eye is, and its contour's distance tile.
    const slab = squared(shape), eyeZ = 'eyeZ' in slab ? slab.eyeZ : [];
    regions.fill(0);
    const contours = ['', ''];
    look.eyes.forEach(({ mark, dx, dy }, slot) => {
      const region = socketRegion(mark);
      regions.set([region.cx + dx, region.cy + dy, region.span, eyeZ[slot] + SOCKET_RISE], 4 * slot);
      sizes.set([region.w, region.h * exposedHeight(region.w, region.h)], 2 * slot);
      contours[slot] = socketKey(mark);
    });

    // Root motion is composited by the painter, so only a turn of the surface or a change of
    // look needs a new image.
    const turn = shown.view
      ? Math.abs(view.cY - shown.view.cY) + Math.abs(view.sY - shown.view.sY) + Math.abs(view.sP - shown.view.sP) + Math.abs(view.cP - shown.view.cP)
      : Infinity;
    if (
      shown.geometry === geometry && shown.pixels === pixels && shown.sheen === sheen && shown.color === look.color && shown.ink === look.ink &&
      contours.every((key, slot) => key === shown.contours[slot]) && regions.every((value, i) => value === shown.regions[i]) &&
      turn < SAME_VIEW / (radius * scale)
    ) {
      return image;
    }
    shown.geometry = geometry;
    shown.view = view;
    shown.pixels = pixels;
    shown.sheen = sheen;
    shown.color = look.color;
    shown.ink = look.ink;
    shown.regions.set(regions);

    look.eyes.forEach(({ mark }, slot) => {
      if (contours[slot] === shown.contours[slot]) return;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, slot * SOCKET_TILE, 0, SOCKET_TILE, SOCKET_TILE, gl.RED, gl.UNSIGNED_BYTE, tileOf(mark, contours[slot]));
    });
    shown.contours = contours;
    gl.uniform4fv(u.eyeRegion, regions);
    gl.uniform2fv(u.eyeSize, sizes);

    const [r, g, b] = readColor(look.color);
    gl.uniform3f(u.color, r / 255, g / 255, b / 255);
    const [inkR, inkG, inkB] = readColor(look.ink);
    gl.uniform3f(u.ink, inkR / 255, inkG / 255, inkB / 255);

    gl.uniform3f(u.pivot, cx, cy, 0);
    gl.uniform3fv(u.extent, geometry.extent);
    gl.uniform1f(u.radius, radius);
    gl.uniform1f(u.sheen, sheen === 'drawn' ? 1 : sheen);
    gl.uniform1f(u.drawn, sheen === 'drawn' ? 1 : 0);
    gl.uniform1f(u.edge, 0);
    // Rotation by yaw, then pitch, as columns.
    gl.uniformMatrix3fv(u.view, false, [view.cY, view.sY * view.sP, -view.sY * view.cP, 0, view.cP, view.sP, view.sY, -view.cY * view.sP, view.facing]);

    gl.viewport(0, 0, pixels, pixels);
    gl.scissor(0, 0, pixels, pixels);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const { vertexArray, coarse, fine } = surfaceOf(shape, geometry, cell);
    const body = scale >= FINE_SOCKETS ? fine : coarse;
    gl.bindVertexArray(vertexArray);
    gl.drawElements(gl.TRIANGLES, body.count, gl.UNSIGNED_INT, 4 * body.start);
    if (sheen === 'drawn') {
      // The outline: the faces turned away, pushed out past the body's edge (see the vertex shader).
      gl.uniform1f(u.edge, OUTLINE);
      gl.cullFace(gl.FRONT);
      gl.drawElements(gl.TRIANGLES, body.count, gl.UNSIGNED_INT, 4 * body.start);
      gl.cullFace(gl.BACK);
    }
    invalidateAfterTurn();
    return image;
  };
}

let renderer: Renderer | null | undefined;

/**
 * Render `shape` under `view` at `scale` pixels per viewBox unit. Null where smooth can't be
 * drawn (no WebGL2, or its context is lost): the caller paints flat instead.
 */
export function renderSmooth(shape: MaterialShape, view: ViewBasis, look: SmoothLook, scale: number, sheen: Sheen = 1): SmoothImage | null {
  if (renderer === undefined) {
    renderer = null;
    try {
      // After a restore everything on the GPU is gone: invalidate cached fallbacks and redraw.
      renderer = createRenderer(() => {
        renderer = undefined;
        invalidateMaterialCache();
        requestFrame();
      });
    } catch (error) {
      console.warn('open-bot-avatar: smooth is unavailable, drawing flat', error);
    }
  }
  return renderer?.(shape, view, look, scale, sheen) ?? null;
}
