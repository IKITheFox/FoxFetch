import { validateDownloadFilename } from '../downloads/download-target';

/** Bind an actual allocation to its captured requested basename at every length.
 * The allocator's last-dot split and suffix 1..9999 are the only expansion;
 * this is not a general 127-character filename policy or a title repair. */
export function validateYouTubeAllocatedFilename(
  requestedName: string,
  actualName: string,
): string {
  if (typeof requestedName !== 'string' || typeof actualName !== 'string')
    throw new Error('DIRECTORY_FILENAME_INVALID');
  validateDownloadFilename(requestedName);
  if (actualName === requestedName) return actualName;
  // The largest expansion is " (9999)". Bound untrusted input before slicing;
  // exact canonical matching below is still required at every shorter length.
  if (actualName.length > requestedName.length + 7)
    throw new Error(
      actualName.length > 120
        ? 'DIRECTORY_FILENAME_INVALID: 单级目录名过长'
        : 'DIRECTORY_FILENAME_INVALID',
    );
  const dot = requestedName.lastIndexOf('.');
  const stem = dot <= 0 ? requestedName : requestedName.slice(0, dot);
  const extension = dot <= 0 ? '' : requestedName.slice(dot);
  const prefix = `${stem} (`;
  const ending = `)${extension}`;
  if (!actualName.startsWith(prefix) || !actualName.endsWith(ending))
    throw new Error('DIRECTORY_FILENAME_INVALID');
  const suffix = actualName.slice(prefix.length, actualName.length - ending.length);
  if (!/^[1-9][0-9]{0,3}$/u.test(suffix)) throw new Error('DIRECTORY_FILENAME_INVALID');
  return actualName;
}
