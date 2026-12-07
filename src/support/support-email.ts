export function buildSupportEmailUrl(recipient: string) {
  const body = 'Please describe what happened:\n\n';
  return `mailto:${encodeURIComponent(recipient)}?subject=${encodeURIComponent('WHATZ IT? Support')}&body=${encodeURIComponent(body)}`;
}
