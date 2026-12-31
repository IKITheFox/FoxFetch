import type { SabrFormat } from 'googlevideo/shared-types';

// Shared by source binding and acquisition. Keep this boundary free of runtime
// transport/streaming imports so identity checks do not load acquisition code.
export function sameFormat(left: SabrFormat, right: SabrFormat): boolean {
  return (
    left.itag === right.itag &&
    left.lastModified === right.lastModified &&
    (left.xtags ?? '') === (right.xtags ?? '') &&
    (left.audioTrackId ?? '') === (right.audioTrackId ?? '')
  );
}

/** The protocol key must uniquely identify the chosen track, including language variants. */
export function validateSabrSelection(formats: SabrFormat[], expected: SabrFormat): void {
  const matches = formats.filter(
    (f) => f.itag === expected.itag && (f.xtags ?? '') === (expected.xtags ?? ''),
  );
  if (matches.length !== 1 || !sameFormat(matches[0]!, expected))
    throw new Error('TRACK_IDENTITY_MISMATCH');
}
