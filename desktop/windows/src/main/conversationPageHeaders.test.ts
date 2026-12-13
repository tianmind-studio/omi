import { describe, expect, it } from 'vitest'
import { exposeConversationPageHeaders } from './conversationPageHeaders'

describe('exposeConversationPageHeaders', () => {
  const url = 'https://api.omi.me/v1/conversations'

  it('sets an expose header when the server sends none', () => {
    const headers: Record<string, string[]> = {}
    exposeConversationPageHeaders({ method: 'GET', url }, headers)
    expect(headers['access-control-expose-headers'].join(',')).toContain('X-Omi-Has-More')
  })

  it('exposes only the paging headers alongside the existing exposed headers', () => {
    const headers = { 'Access-Control-Expose-Headers': ['X-Existing'] }
    exposeConversationPageHeaders({ method: 'GET', url: url + '?limit=100' }, headers)
    expect(headers).toEqual({
      'Access-Control-Expose-Headers': [
        'X-Existing',
        'X-Omi-Has-More, X-Omi-Conversation-Page-Size, X-Omi-Next-Cursor, X-Omi-List-Truncated'
      ]
    })
  })

  it.each([
    ['GET', url + '/example'],
    ['GET', 'https://example.org/v1/conversations'],
    ['POST', url],
    ['OPTIONS', url]
  ])('leaves %s %s alone', (method, url) => {
    const headers = {}
    exposeConversationPageHeaders({ method, url }, headers)
    expect(headers).toEqual({})
  })
})
