import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	buildPlayerHtml,
	speakingIntervals,
} from '../plugins/call-tools/js/pure/player.ts'

test('speakingIntervals closes open intervals at duration', () => {
	const intervals = speakingIntervals(
		[
			{ userId: '1', atMs: 1000, speaking: true },
			{ userId: '1', atMs: 3000, speaking: false },
			{ userId: '2', atMs: 2000, speaking: true },
		],
		5000,
	)
	assert.deepEqual(intervals.get('1'), [[1000, 3000]])
	assert.deepEqual(intervals.get('2'), [[2000, 5000]])
})

test('buildPlayerHtml escapes names and embeds the wav file name', () => {
	const html = buildPlayerHtml({
		title: 'Call <script>alert(1)</script>',
		wavFileName: 'call.wav',
		durationMs: 60000,
		sampleRate: 48000,
		channels: 1,
		mixed: true,
		participants: [
			{
				id: '1',
				name: 'A<b>',
				username: 'ab',
				avatarUrl: 'https://x.test/a.png?a=1&b=2',
			},
		],
		events: [{ userId: '1', atMs: 1000, speaking: true }],
	})
	assert.ok(html.includes('src="call.wav"'))
	assert.ok(!html.includes('<script>alert(1)</script>'))
	assert.ok(html.includes('A&lt;b&gt;'))
	assert.ok(html.includes('a=1&amp;b=2'))
	assert.ok(html.includes('gravação mixada'))
})
