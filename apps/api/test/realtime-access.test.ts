import { describe, it, expect } from 'vitest'
import { authorizeChannelAccess, applyRealtimeIdentityParams } from '../src/server/realtime/access'

const user = (overrides: Record<string, unknown> = {}) => ({
  userId: 'user-1',
  isAdmin: false,
  activeOrganizationId: 'org-1',
  ...overrides,
})

describe('Autorização de canais realtime', () => {
  it('canais livres continuam acessíveis a usuários autenticados', () => {
    expect(authorizeChannelAccess('taskflow-collab', user()).allowed).toBe(true)
    expect(authorizeChannelAccess('chat:room_1', user()).allowed).toBe(true)
  })

  it('canais de sistema e CDC exigem admin/service_role', () => {
    expect(authorizeChannelAccess('db:users', user()).allowed).toBe(false)
    expect(authorizeChannelAccess('_ek_admins', user()).allowed).toBe(false)
    expect(authorizeChannelAccess('db:users', user({ isAdmin: true })).allowed).toBe(true)
  })

  it('canal pessoal user:<id> só é acessível pelo próprio usuário', () => {
    expect(authorizeChannelAccess('user:user-1', user()).allowed).toBe(true)
    expect(authorizeChannelAccess('user:user-2', user()).allowed).toBe(false)
    expect(authorizeChannelAccess('user:user-2', user({ isAdmin: true })).allowed).toBe(true)
    expect(authorizeChannelAccess('user:', user()).allowed).toBe(false)
  })

  it('canal de organização org:<id> exige a organização ativa da sessão', () => {
    expect(authorizeChannelAccess('org:org-1', user()).allowed).toBe(true)
    expect(authorizeChannelAccess('org:org-2', user()).allowed).toBe(false)
    expect(authorizeChannelAccess('org:org-2', user({ activeOrganizationId: undefined })).allowed).toBe(
      false,
    )
    expect(authorizeChannelAccess('org:org-2', user({ isAdmin: true })).allowed).toBe(true)
  })

  it('rejeita canal vazio', () => {
    expect(authorizeChannelAccess('   ', user()).allowed).toBe(false)
  })

  it('descarta parâmetros de identidade enviados pelo cliente', () => {
    const url = new URL(
      'http://x/api/v1/realtime/ws?userId=victim&isAdmin=true&activeOrganizationId=org-victim&channel=user:victim',
    )
    applyRealtimeIdentityParams(url, { userId: 'me', isAdmin: false, activeOrganizationId: 'org-1' })

    expect(url.searchParams.get('userId')).toBeNull()
    expect(url.searchParams.get('isAdmin')).toBe('false')
    expect(url.searchParams.get('activeOrganizationId')).toBe('org-1')
    // Canal não é identidade: permanece e é autorizado depois.
    expect(url.searchParams.get('channel')).toBe('user:victim')

    const withoutOrg = new URL('http://x/ws?activeOrganizationId=org-victim')
    applyRealtimeIdentityParams(withoutOrg, { isAdmin: false })
    expect(withoutOrg.searchParams.get('activeOrganizationId')).toBeNull()
  })
})
