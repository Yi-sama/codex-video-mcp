// Avoid storing temporary media URLs and pasted credentials in conversation history.
// A quoted value may include spaces; a generated title can end mid-value.
const sensitive = /blob:\S*|\bBearer\s+\S+|\bsk-[\w-]{10,}|https?:\/\/[^/\s]+@\S*|[?&](?:[^=&\s]*token|api[_-]?key|signature|x-amz-signature)=\S*|["']?\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|client[_-]?secret|secret|token)["']?\s*[:=]\s*(?:"(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$)|[^\s,;}]+)/gi;
export const cleanText = value => typeof value === 'string' ? value.replace(sensitive, '…') : '';
export const privateText = value => typeof value === 'string' && cleanText(value) !== value;
export function containsPrivateText(value) {
  if (typeof value === 'string') return privateText(value);
  return !!value && typeof value === 'object' && Object.values(value).some(containsPrivateText);
}
