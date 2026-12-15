import { renderSmooth } from '../smooth/renderer.ts';
import type { CanvasMaterial } from './material.ts';

/** Opt-in drawn finish: a pale flat fill, a darker outline and one soft shade, like an illustration. Shares the smooth renderer. */
export const drawn: CanvasMaterial = {
  id: 'drawn',
  margin: 4,
  render: (...args) => renderSmooth(...args, 'drawn'),
};
