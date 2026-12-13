import { expect, it, vi } from 'vitest'
import { omiApi } from '../apiClient'
import { deleteCloudConversation } from './mutations'

vi.mock('../apiClient', () => ({ omiApi: { delete: vi.fn() } }))
vi.mock('../analytics', () => ({ trackEvent: vi.fn() }))

it('an explicit cloud conversation delete also removes the extracted memories', async () => {
  await deleteCloudConversation('conv-1')

  expect(omiApi.delete).toHaveBeenCalledTimes(1)
  expect(omiApi.delete).toHaveBeenCalledWith('/v1/conversations/conv-1?cascade=true')
})
