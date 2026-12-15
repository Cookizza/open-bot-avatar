import { renderSmooth } from '../smooth/renderer.ts';
import type { CanvasMaterial } from './material.ts';

/** Opt-in smooth finish: a solid, softly lit body. No WebGL context is created until the first render. */
export const smooth: CanvasMaterial = {
  id: 'smooth',
  margin: 2,
  render: (...args) => renderSmooth(...args),
};
