import { isValidMode } from './registry.js';

export async function fetchModes(signal) {
  const res = await fetch('/data/modes.json', { cache: 'no-store', signal });
  if (!res.ok) throw new Error(`Modes HTTP ${res.status}`);
  const data = await res.json();
  if (!data || !Array.isArray(data.modes)) {
    throw new Error('Invalid /data/modes.json payload');
  }
  return data;
}

export async function fetchManifest(mode, signal) {
  if (!isValidMode(mode)) throw new Error(`Invalid mode: ${mode}`);
  const res = await fetch(`/data/manifest/${mode}.json`, { cache: 'no-store', signal });
  if (!res.ok) throw new Error(`Manifest HTTP ${res.status}`);
  const m = await res.json();
  if (!m || m.id !== mode || !m.intro || typeof m.intro.duration !== 'number') {
    throw new Error(`Malformed manifest for ${mode}`);
  }
  return m;
}
