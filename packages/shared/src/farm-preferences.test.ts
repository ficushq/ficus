import { describe, expect, test } from 'bun:test'
import {
  FARM_BULLETIN_SEEN_MAX,
  FARM_STYLES,
  isFarmBulletinSeen,
  isFarmStyle,
  readFarmSettings,
  validateFarmSettingsPatch,
} from './farm-preferences'

describe('farm settings patches', () => {
  test('accept every farm style, and an empty change', () => {
    for (const style of FARM_STYLES)
      expect(validateFarmSettingsPatch({ style })).toEqual({ ok: true, patch: { style } })
    expect(validateFarmSettingsPatch({})).toEqual({ ok: true, patch: {} })
  })

  test('accept sound on or off, together with a style', () => {
    expect(validateFarmSettingsPatch({ sound: true })).toEqual({ ok: true, patch: { sound: true } })
    expect(validateFarmSettingsPatch({ style: 'futurist', sound: false })).toEqual({
      ok: true,
      patch: { style: 'futurist', sound: false },
    })
    for (const sound of ['on', 1, null, {}]) expect(validateFarmSettingsPatch({ sound }).ok).toBe(false)
    expect(validateFarmSettingsPatch({ multiplayer: false })).toEqual({ ok: true, patch: { multiplayer: false } })
    expect(validateFarmSettingsPatch({ multiplayer: 'solo' }).ok).toBe(false)
    expect(validateFarmSettingsPatch({ welcomed: true })).toEqual({ ok: true, patch: { welcomed: true } })
    expect(validateFarmSettingsPatch({ welcomed: 'yes' }).ok).toBe(false)
  })

  test('accept when each bulletin board was last opened, within limits', () => {
    const seen = {
      'sq-docs': '2026-12-09T10:00:00.000Z',
      '7d1e2c3a-0000-4000-8000-000000000001': '2026-12-08T09:00:00Z',
    }
    expect(validateFarmSettingsPatch({ bulletinSeen: seen })).toEqual({ ok: true, patch: { bulletinSeen: seen } })
    expect(validateFarmSettingsPatch({ bulletinSeen: {} }).ok).toBe(true)
    const full = Object.fromEntries(
      Array.from({ length: FARM_BULLETIN_SEEN_MAX }, (_, k) => [`sq-${k}`, '2026-12-09T10:00:00Z'])
    )
    expect(validateFarmSettingsPatch({ bulletinSeen: full }).ok).toBe(true)
    for (const bulletinSeen of [
      { ...full, 'sq-extra': '2026-12-09T10:00:00Z' },
      { 'sq-docs': 'yesterday' },
      { 'sq-docs': 5 },
      { 'not a squad': '2026-12-09T10:00:00Z' },
      { 'sq-docs': '2026-12-09T10:00:00.000000000000000000000Z' },
      ['sq-docs'],
      'sq-docs',
      null,
    ])
      expect(validateFarmSettingsPatch({ bulletinSeen }).ok).toBe(false)
    expect(isFarmBulletinSeen(seen)).toBe(true)
  })

  test('a full bulletinSeen patch fits the 4 KB body Core accepts for farm settings', () => {
    const uuid = (k: number) => `7d1e2c3a-0000-4000-8000-${String(k).padStart(12, '0')}`
    const bulletinSeen = Object.fromEntries(
      Array.from({ length: FARM_BULLETIN_SEEN_MAX }, (_, k) => [uuid(k), '2026-12-09T10:00:00.000Z'])
    )
    expect(validateFarmSettingsPatch({ bulletinSeen }).ok).toBe(true)
    const body = JSON.stringify({ expectedUserId: uuid(999), settings: { bulletinSeen } })
    expect(new TextEncoder().encode(body).length).toBeLessThan(4096)
  })

  test('reject unknown keys, invalid values and non-objects', () => {
    for (const style of ['grid', 'farm', '', 'NOSTALGIC', null, 1, {}])
      expect(validateFarmSettingsPatch({ style }).ok).toBe(false)
    expect(validateFarmSettingsPatch({ style: 'blueprint', zoom: 2 }).ok).toBe(false)
    for (const input of [null, undefined, 'blueprint', ['style'], 3])
      expect(validateFarmSettingsPatch(input).ok).toBe(false)
  })
})

describe('reading stored settings', () => {
  test('keeps known, valid keys and drops the rest', () => {
    expect(readFarmSettings({ style: 'sketchbook' })).toEqual({ style: 'sketchbook' })
    expect(readFarmSettings({ style: 'sketchbook', retired: true })).toEqual({ style: 'sketchbook' })
    expect(readFarmSettings({ style: 'grid' })).toEqual({})
    expect(readFarmSettings({ sound: false, style: 'blueprint' })).toEqual({ sound: false, style: 'blueprint' })
    expect(readFarmSettings({ sound: 'on' })).toEqual({})
    expect(readFarmSettings({ bulletinSeen: { 'sq-a': '2026-12-09T10:00:00Z' } })).toEqual({
      bulletinSeen: { 'sq-a': '2026-12-09T10:00:00Z' },
    })
    expect(readFarmSettings({ bulletinSeen: { 'sq-a': 'soon' }, sound: true })).toEqual({ sound: true })
    expect(readFarmSettings(null)).toEqual({})
    expect(readFarmSettings('style')).toEqual({})
  })

  test('isFarmStyle narrows', () => {
    expect(isFarmStyle('blueprint')).toBe(true)
    expect(isFarmStyle('neon')).toBe(false)
  })
})
