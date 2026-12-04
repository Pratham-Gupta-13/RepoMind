import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { scanForSecrets } from '../src/services/secret-scan.service.js'

// Fake values are assembled at run time so that no secret-shaped text is committed.
const fake = {
  privateKey: ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
  githubClassic: 'ghp_' + 'a1B2'.repeat(9),
  githubFineGrained: 'github_' + 'pat_' + 'A1_b'.repeat(20),
  githubInstallation: 'ghs_' + '12345_' + 'eyJh.eyJp-c3Mi.'.repeat(20),
  aws: 'AKIA' + 'ABCD1234EFGH5678',
  slack: 'xoxb-' + '1234567890-abcdefghij',
  stripe: 'sk_' + 'live_' + 'a1B2c3D4'.repeat(3),
  google: 'AIza' + 'Sy_'.repeat(11) + 'ab',
}

describe('scanForSecrets', () => {
  test('detects private-key headers of several types', () => {
    for (const type of ['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED ']) {
      const header = ['-----BEGIN ', type, 'PRIVATE KEY-----'].join('')

      assert.deepEqual(scanForSecrets(`const key = \`${header}\``), ['private-key'])
    }

    const pgp = ['-----BEGIN ', 'PGP PRIVATE KEY BLOCK-----'].join('')
    assert.deepEqual(scanForSecrets(pgp), ['private-key'])
  })

  test('detects GitHub tokens', () => {
    for (const value of [fake.githubClassic, fake.githubFineGrained, fake.githubInstallation]) {
      assert.deepEqual(scanForSecrets(`token: "${value}"`), ['github-token'])
    }
  })

  test('detects AWS, Slack, Stripe and Google credentials', () => {
    assert.deepEqual(scanForSecrets(`id=${fake.aws}`), ['aws-access-key-id'])
    assert.deepEqual(scanForSecrets(`'${fake.slack}'`), ['slack-token'])
    assert.deepEqual(scanForSecrets(`'${fake.stripe}'`), ['stripe-secret-key'])
    assert.deepEqual(scanForSecrets(`'${fake.google}'`), ['google-api-key'])
  })

  test('reports categories only, never the matched value', () => {
    const result = scanForSecrets(Object.values(fake).join('\n'))

    assert.equal(result.length, 6)
    for (const value of Object.values(fake)) {
      assert.ok(!JSON.stringify(result).includes(value))
    }
  })

  test('ignores ordinary code and public keys', () => {
    const text = [
      'const token = process.env.GITHUB_TOKEN',
      ['-----BEGIN ', 'PUBLIC KEY-----'].join(''),
      'const prefix = "ghp_"',
      'AKIA and xoxb- and sk_live_ are prefixes',
      'const task_test_helper = 1',
    ].join('\n')

    assert.deepEqual(scanForSecrets(text), [])
  })
})