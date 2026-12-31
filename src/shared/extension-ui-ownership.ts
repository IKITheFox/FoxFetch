/** Private content-realm identity, never a page-controlled ID/attribute allowlist.
 * Hosts contain extension UI in their shadow tree. Weak membership neither keeps
 * removed UI alive nor needs clearing before its removal mutation is delivered.
 */
const hosts = new WeakSet<Node>();

export function markExtensionUiHost(host: Element): void {
  hosts.add(host);
}

export function isExtensionUiHost(node: Node): boolean {
  return hosts.has(node);
}

export function isExtensionUiNode(node: Node): boolean {
  let current: Node | null = node;
  while (current) {
    if (hosts.has(current)) return true;
    // Cross shadow boundaries without relying on the caller's realm constructor.
    current =
      current.parentNode ??
      (current.nodeType === 11 && 'host' in current ? (current as ShadowRoot).host : null);
  }
  return false;
}

/** Mixed page/UI child lists remain relevant; only wholly-owned changes vanish. */
export function isExtensionUiMutation(record: MutationRecord): boolean {
  if (isExtensionUiNode(record.target)) return true;
  if (record.type !== 'childList') return false;
  if (record.addedNodes.length + record.removedNodes.length === 0) return false;
  // Native mutation batches can be large. Decide ownership without first
  // copying every node, and stop as soon as one page-owned node is found.
  for (const nodes of [record.addedNodes, record.removedNodes]) {
    for (const node of nodes) {
      if (!isExtensionUiNode(node)) return false;
    }
  }
  return true;
}
