// Allowing a cross-origin GET does not make its custom headers readable by
// renderer JavaScript. Keep the server's existing exposed headers intact.
export function exposeConversationPageHeaders(
  details: { method: string; url: string },
  headers: Record<string, string[]>
): void {
  if (
    details.method !== 'GET' ||
    details.url.split('?', 1)[0] !== 'https://api.omi.me/v1/conversations'
  ) {
    return
  }
  const expose = 'access-control-expose-headers'
  const key = Object.keys(headers).find((name) => name.toLowerCase() === expose) ?? expose
  headers[key] = [
    ...(headers[key] ?? []),
    'X-Omi-Has-More, X-Omi-Conversation-Page-Size, X-Omi-Next-Cursor, X-Omi-List-Truncated'
  ]
}
