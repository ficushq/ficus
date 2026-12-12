import { describe, expect, test } from 'bun:test'
import { recordingRunner } from './runner'
import { verifyLegacySourceDatabase } from './source-managed-postgres'

const id = '4'.repeat(64)
const imageId = `sha256:${'5'.repeat(64)}`
const databaseUrl = 'postgres://postgres:postgres@localhost:5437/ficus'
const input = { label: 'ficus', root: '/fixtures/registered-checkout', databaseUrl }
const cluster = {
  database: 'ficus',
  connectedDatabase: 'ficus',
  oid: '16384',
  systemIdentifier: '7550827100506381801',
  role: 'postgres',
  owner: 'postgres',
  dedicated: true,
  superuser: true,
}
const container = {
  Id: id,
  Name: '/postgres-ficus',
  Image: imageId,
  Config: { Image: 'paradedb/paradedb:latest' },
  State: { Running: true },
  Mounts: [{ Type: 'volume', Name: 'ficus_postgres-data', Destination: '/var/lib/postgresql' }],
  NetworkSettings: { Ports: { '5432/tcp': [{ HostPort: '5437', HostIp: '127.0.0.1' }] } },
}

const socketCluster = { ...cluster, connectedDatabase: 'postgres' }

function fixture(inspect: object = container, socket: object = socketCluster, tcp: object = cluster) {
  const { runner, calls } = recordingRunner({
    'docker inspect --type container --format {{json .}} postgres-ficus': { stdout: JSON.stringify(inspect) },
    [`docker exec --user postgres ${id} psql`]: { stdout: JSON.stringify(socket) },
  })
  const probes: string[] = []
  const verify = (url = databaseUrl) =>
    verifyLegacySourceDatabase({ ...input, databaseUrl: url }, runner, async (checkedUrl) => {
      probes.push(checkedUrl)
      return tcp
    })
  return { calls, probes, verify }
}

describe('installer-owned PostgreSQL control target', () => {
  test('ties the published source DSN to the exact dedicated database reached through the immutable container ID', async () => {
    const { verify, calls, probes } = fixture()
    expect(await verify()).toEqual({
      containerId: id,
      imageId,
      volume: 'ficus_postgres-data',
      database: 'ficus',
      oid: 16384,
      systemIdentifier: cluster.systemIdentifier,
    })
    expect(calls.map((call) => call.command.slice(0, 6))).toEqual([
      ['docker', 'inspect', '--type', 'container', '--format', '{{json .}}'],
      ['docker', 'exec', '--user', 'postgres', id, 'psql'],
    ])
    expect(probes).toEqual([databaseUrl])
  })

  test('does not discover admin access based on the shape of an external or unowned local DSN', async () => {
    const external = fixture()
    await expect(external.verify('postgres://postgres:postgres@external.example/ficus')).rejects.toThrow(
      'setup-managed'
    )
    expect(external.calls).toHaveLength(0)
    const otherVolume = fixture({ ...container, Mounts: [{ ...container.Mounts[0], Name: 'other_storage' }] })
    await expect(otherVolume.verify()).rejects.toThrow('container does not match')
    expect(otherVolume.calls).toHaveLength(1)
    expect(otherVolume.probes).toHaveLength(0)
  })

  test('does not treat another cluster, another database or a shared cluster as the managed target', async () => {
    await expect(
      fixture(container, socketCluster, { ...cluster, systemIdentifier: '7550827100506381899' }).verify()
    ).rejects.toThrow('TCP database does not match')
    await expect(fixture(container, socketCluster, { ...cluster, oid: '16385' }).verify()).rejects.toThrow(
      'TCP database does not match'
    )
    await expect(
      fixture(container, socketCluster, { ...cluster, connectedDatabase: 'other' }).verify()
    ).rejects.toThrow('TCP database does not match')
    const shared = fixture(container, { ...socketCluster, dedicated: false })
    await expect(shared.verify()).rejects.toThrow('does not control a dedicated legacy Core database')
    expect(shared.probes).toHaveLength(0)
  })
})
