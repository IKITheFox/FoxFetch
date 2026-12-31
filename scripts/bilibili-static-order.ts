/** Build-only ordering contract; runtime public markers cannot establish provenance. */
interface StaticContentScript {
  js?: string[] | undefined;
  matches?: readonly string[] | undefined;
  run_at?: string | undefined;
  world?: string | undefined;
  all_frames?: boolean | undefined;
  match_about_blank?: boolean | undefined;
  match_origin_as_fallback?: boolean | undefined;
  exclude_matches?: readonly string[] | undefined;
  include_globs?: readonly string[] | undefined;
  exclude_globs?: readonly string[] | undefined;
}

const BILIBILI_MATCHES = ['https://bilibili.com/*', 'https://*.bilibili.com/*'];
const PEER_MATCHES = [
  ...BILIBILI_MATCHES,
  'https://youtube.com/*',
  'https://*.youtube.com/*',
  'https://youtube-nocookie.com/*',
  'https://*.youtube-nocookie.com/*',
];

function hasExpectedScope(script: StaticContentScript, allowed: readonly string[]): boolean {
  const { matches } = script;
  return (
    !!matches &&
    new Set(matches).size === matches.length &&
    BILIBILI_MATCHES.every((match) => matches.includes(match)) &&
    matches.every((match) => allowed.includes(match)) &&
    !script.match_about_blank &&
    !script.match_origin_as_fallback &&
    !script.exclude_matches?.length &&
    !script.include_globs?.length &&
    !script.exclude_globs?.length
  );
}

export function orderBilibiliStaticOwnerScripts(manifest: {
  content_scripts?: StaticContentScript[] | undefined;
}): void {
  const scripts = manifest.content_scripts;
  if (!scripts) return;
  const mainFile = 'content-scripts/bilibili-manifest-main.js';
  const isolatedFile = 'content-scripts/media-auto.js';
  const closeFile = 'content-scripts/bilibili-history-close.js';
  const main = scripts.filter((script) => script.js?.includes(mainFile));
  const isolated = scripts.filter((script) => script.js?.includes(isolatedFile));
  const close = scripts.filter((script) => script.js?.includes(closeFile));
  if (!main.length && !isolated.length && !close.length) return;
  if (main.length !== 1 || isolated.length !== 1 || close.length !== 1)
    throw new Error('BILIBILI_STATIC_OWNER_PAIR_MISSING_OR_DUPLICATED');
  const owner = main[0]!,
    peer = isolated[0]!,
    closeGroup = close[0]!;
  if (
    owner === peer ||
    owner.world !== 'MAIN' ||
    closeGroup.world !== 'MAIN' ||
    (peer.world !== undefined && peer.world !== 'ISOLATED') ||
    owner.run_at !== 'document_start' ||
    peer.run_at !== 'document_start' ||
    closeGroup.run_at !== 'document_start' ||
    owner.all_frames === true ||
    peer.all_frames === true ||
    closeGroup.all_frames === true ||
    owner.js!.filter((file) => file === mainFile).length !== 1 ||
    peer.js!.filter((file) => file === isolatedFile).length !== 1 ||
    closeGroup.js!.filter((file) => file === closeFile).length !== 1
  )
    throw new Error('BILIBILI_STATIC_OWNER_WORLD_OR_STAGE_INVALID');
  if (
    !hasExpectedScope(owner, BILIBILI_MATCHES) ||
    !hasExpectedScope(peer, PEER_MATCHES) ||
    !hasExpectedScope(closeGroup, BILIBILI_MATCHES)
  )
    throw new Error('BILIBILI_STATIC_OWNER_MATCHES_INVALID');

  // WXT groups identical registrations. Split the finalizer into its own MAIN
  // entry so it runs after the peer, even when the peer cannot enroll.
  let finalizer = closeGroup;
  if (closeGroup.js!.length !== 1) {
    closeGroup.js = closeGroup.js!.filter((file) => file !== closeFile);
    finalizer = {
      js: [closeFile],
      matches: closeGroup.matches,
      run_at: 'document_start',
      world: 'MAIN',
    };
  }
  if (owner.js![0] !== mainFile)
    owner.js = [mainFile, ...owner.js!.filter((file) => file !== mainFile)];
  const peerIndex = scripts.indexOf(peer);
  if (scripts[peerIndex - 1] === owner && scripts[peerIndex + 1] === finalizer) return;
  if (finalizer === closeGroup) scripts.splice(scripts.indexOf(finalizer), 1);
  scripts.splice(scripts.indexOf(owner), 1);
  scripts.splice(scripts.indexOf(peer), 1, owner, peer, finalizer);
}
