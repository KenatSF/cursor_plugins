export const MANIFESTS = ["pstack/plugin.json", "pstack/.cursor-plugin/plugin.json"];

export function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`version ${JSON.stringify(version)} is not x.y.z`);
  return match.slice(1).map(Number);
}

export function isNewer(version, than) {
  const [left, right] = [parseVersion(version), parseVersion(than)];
  const at = left.findIndex((part, index) => part !== right[index]);
  return at !== -1 && left[at] > right[at];
}

export function nextPatch(version) {
  const [major, minor, patch] = parseVersion(version);
  return `${major}.${minor}.${patch + 1}`;
}
