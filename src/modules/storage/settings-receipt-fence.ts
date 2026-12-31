import { settingsOrderReceipt, type SettingsOrderReceipt } from './settings-order-receipt';

/** The same receipt fence is used by bootstrap, live events and save replies. */
export class SettingsReceiptFence {
  private latest: SettingsOrderReceipt | undefined;
  get authorityId(): string | undefined {
    return this.latest?.authorityId;
  }

  get current(): SettingsOrderReceipt | undefined {
    return this.latest && settingsOrderReceipt(this.latest);
  }
  accept(value: unknown, authoritative = false): 'applied' | 'ignored' | 'resync' {
    let receipt: SettingsOrderReceipt;
    try {
      receipt = settingsOrderReceipt(value);
    } catch {
      return 'resync';
    }
    const current = this.latest;
    if (current?.authorityId !== receipt.authorityId && current && !authoritative) return 'resync';
    if (current?.authorityId === receipt.authorityId) {
      if (receipt.revision < current.revision) return 'ignored';
      if (receipt.revision === current.revision) {
        // Both records are private copies built in schema order by settingsOrderReceipt.
        // The public getter also copies, so no caller can reorder the retained settings.
        if (
          receipt.requestId !== current.requestId ||
          JSON.stringify(receipt.settings) !== JSON.stringify(current.settings)
        )
          return 'resync';
        return 'ignored';
      }
    }
    this.latest = receipt;
    return 'applied';
  }
}
