/**
 * Mode registry (Strategy + Registry pattern, open/closed for additional flowers).
 */
export const MODES = {
  tulip: {
    id: 'tulip',
    kind: 'framepack',
    buttonLabel: 'Rose',
    ariaSwitchLabel: 'Switch to rose animation',
    title: 'Tulip 3D Botanical Animation',
    accent: '#4ea8ff',
    accentDark: '#1f4fbf',
    accentGlow: 'rgba(78, 168, 255, 0.6)',
    zoomLandscape: 1.0,
    zoomPortrait: 1.0,
    bloomStartSec: 3.2,
    bloomEndSec: 15.0,
  },
  rose: {
    id: 'rose',
    kind: 'framepack',
    buttonLabel: 'Tulip',
    ariaSwitchLabel: 'Switch to tulip animation',
    title: 'Rose 3D Botanical Animation',
    accent: '#B3122B',
    accentDark: '#7a0a1c',
    accentGlow: 'rgba(179, 18, 43, 0.65)',
    zoomLandscape: 0.80,
    zoomPortrait: 0.88,
    bloomStartSec: 2.0,
    bloomEndSec: 12.0,
  },
  moon: {
    id: 'moon',
    kind: 'realtime',
    buttonLabel: 'Tulip',
    ariaSwitchLabel: 'Switch to tulip animation',
    title: 'Moon 3D Lunar Observation',
    accent: '#cbd5e1',
    accentDark: '#475569',
    accentGlow: 'rgba(203, 213, 225, 0.5)',
  },
};

export function nextMode(mode) {
  if (mode === 'tulip') return 'rose';
  if (mode === 'rose') return 'moon';
  return 'tulip';
}

export const otherMode = nextMode;

export function getModeConfig(mode) {
  return MODES[mode] || MODES.tulip;
}

export function isValidMode(mode) {
  return mode === 'tulip' || mode === 'rose' || mode === 'moon';
}
