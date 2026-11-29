/**
 * Mode registry (Strategy + Registry pattern, open/closed for additional flowers).
 */
export const MODES = {
  tulip: {
    id: 'tulip',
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
};

export function otherMode(mode) {
  return mode === 'tulip' ? 'rose' : 'tulip';
}

export function getModeConfig(mode) {
  return MODES[mode] || MODES.tulip;
}

export function isValidMode(mode) {
  return mode === 'tulip' || mode === 'rose';
}
