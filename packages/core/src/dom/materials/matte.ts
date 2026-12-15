import { renderSmooth } from '../smooth/renderer.ts';
import type { CanvasMaterial } from './material.ts';

/** Opt-in matte finish: the smooth body without its sheen, with a fine grain like clay. Shares the smooth renderer. */
export const matte: CanvasMaterial = {
  id: 'matte',
  margin: 2,
  render: (...args) => renderSmooth(...args, 0),
};
