import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createOperationTracker, isCurrentAnalysisRequest } from '../lib/analysis-request-state.js'

const key = (repo, base, depth, impact = 'head-a') => JSON.stringify([repo, base, depth, impact])

describe('analysis request identity and busy tracking', () => {
  test('rejects a Module 8 response after base changes while loading', () => {
    assert.equal(isCurrentAnalysisRequest(key('repo', 'v2', 10), key('repo', 'v1', 10)), false)
  })
  test('rejects a Module 8 response after depth changes while loading', () => {
    assert.equal(isCurrentAnalysisRequest(key('repo', 'v1', 5), key('repo', 'v1', 10)), false)
  })
  test('rejects a Module 9 response after base changes while loading', () => {
    assert.equal(isCurrentAnalysisRequest(key('repo', 'v2', 10), key('repo', 'v1', 10)), false)
  })
  test('rejects a response after repository changes while the old request is pending', () => {
    assert.equal(isCurrentAnalysisRequest(key('repo-b', 'v1', 10), key('repo-a', 'v1', 10)), false)
  })
  test('a previous request cannot replace results from a newer comparison', () => {
    const current = key('repo', 'v2', 10)
    assert.equal(isCurrentAnalysisRequest(current, key('repo', 'v1', 10)), false)
    assert.equal(isCurrentAnalysisRequest(current, current), true)
  })
  test('invalidates dependent results when the Module 7 comparison identity changes', () => {
    assert.equal(isCurrentAnalysisRequest(key('repo', 'v1', 10, 'head-b'), key('repo', 'v1', 10, 'head-a')), false)
  })
  test('report inputs accept only results from the same full comparison key', () => {
    const expected = key('repo', 'v1', 5, 'base-sha:head-sha')
    const results = [expected, key('repo', 'v2', 5, 'base-sha:head-sha'), key('repo', 'v1', 10, 'base-sha:head-sha')]
    assert.deepEqual(results.filter((candidate) => isCurrentAnalysisRequest(expected, candidate)), [expected])
  })
  test('one operation finishing does not clear another operation busy state', () => {
    const states = []
    const setBusy = createOperationTracker((busy) => states.push(busy))
    setBusy('recommendations:old', true)
    setBusy('scenarios:new', true)
    setBusy('recommendations:old', false)
    assert.equal(states.at(-1), true)
    setBusy('scenarios:new', false)
    assert.equal(states.at(-1), false)
  })
})
