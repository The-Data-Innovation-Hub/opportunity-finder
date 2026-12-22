// The daily Azure cost query waits out Cost Management's rate limit (BEH-012).
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fetchDailyCost} from '../Worker/AzureCost.js'

const ok = () => Response.json({properties: {
	columns: [{name: 'Cost'}, {name: 'UsageDate'}, {name: 'Currency'}], rows: [[1.25, 20261221, 'GBP']]}})
const failed = (status, headers = {}) => new Response('', {status, headers})

// Answers each query with the next response, and records waits instead of waiting.
const run = async (responses) => {
	const waits = [], logs = []
	let queries = 0
	const result = await fetchDailyCost({scope: '/subscriptions/s/resourceGroups/g', now: new Date('2026-12-22T05:00:00Z'),
		credential: {getToken: async () => ({token: 't'})}, fetchImpl: async () => responses[queries++](),
		wait: async (ms) => { waits.push(ms) }, log: (line) => logs.push(line)}).catch((error) => error)
	return {result, waits, logs, queries}
}

test('BEH-012 a cost query that works first time does not wait', async () => {
	const r = await run([ok])
	assert.deepEqual(r.result, [{day: '2026-12-21', amount: 1.25, currency: 'GBP'}])
	assert.deepEqual([r.waits, r.queries], [[], 1])
})

test('BEH-012 a rate-limited cost query waits longer each time, then succeeds', async () => {
	const r = await run([() => failed(429), () => failed(429), () => failed(429), ok])
	assert.equal(r.result.length, 1)
	assert.deepEqual(r.waits, [60_000, 120_000, 240_000])
	assert.equal(r.logs.length, 3)
})

test('BEH-012 the wait follows the longest time Azure asks for, up to 4 minutes', async () => {
	const r = await run([
		() => failed(429, {'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after': '90', 'x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after': '15'}),
		() => failed(429, {'retry-after': '3600'}),
		() => failed(429, {'retry-after': 'Tue, 22 Dec 2026 06:00:00 GMT'}),
		ok,
	])
	assert.equal(r.result.length, 1)
	assert.deepEqual(r.waits, [90_000, 240_000, 240_000])
})

test('BEH-012 a cost query still limited after three waits fails, and other errors fail at once', async () => {
	const limited = await run(Array(4).fill(() => failed(429)))
	assert.deepEqual([limited.result.code, limited.queries], ['COST_429', 4])
	const denied = await run([() => failed(403)])
	assert.deepEqual([denied.result.code, denied.waits, denied.queries], ['COST_403', [], 1])
})
