export function normalizeVersion(value: string): string | undefined {
  const version = value.startsWith('v') ? value.slice(1) : value;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (match?.[0] !== version) return undefined;
  if (match[4]?.split('.').some(identifier => /^0\d+$/.test(identifier))) return undefined;
  return version;
}
