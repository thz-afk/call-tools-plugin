export interface PlayerParticipant {
	id: string
	name: string
	username: string
	avatarUrl?: string
}

export interface SpeakingEvent {
	userId: string
	atMs: number
	speaking: boolean
}

export interface PlayerSession {
	title: string
	wavFileName: string
	durationMs: number
	sampleRate: number
	channels: number
	mixed: boolean
	participants: PlayerParticipant[]
	events: SpeakingEvent[]
}

function escapeHtml(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;')
}

/** Builds speaking intervals per user from start/stop transitions. */
export function speakingIntervals(
	events: SpeakingEvent[],
	durationMs: number,
): Map<string, Array<[number, number]>> {
	const sorted = [...events].sort((a, b) => a.atMs - b.atMs)
	const open = new Map<string, number>()
	const result = new Map<string, Array<[number, number]>>()
	const push = (userId: string, start: number, end: number) => {
		if (end <= start) return
		const list = result.get(userId) ?? []
		list.push([start, end])
		result.set(userId, list)
	}
	for (const event of sorted) {
		if (event.speaking) {
			if (!open.has(event.userId)) open.set(event.userId, event.atMs)
		} else {
			const start = open.get(event.userId)
			if (start !== undefined) {
				push(event.userId, start, Math.min(event.atMs, durationMs))
				open.delete(event.userId)
			}
		}
	}
	for (const [userId, start] of open) push(userId, start, durationMs)
	return result
}

export function formatClock(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000))
	const minutes = Math.floor(totalSeconds / 60)
	const seconds = totalSeconds % 60
	return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

/**
 * Standalone HTML player. Put it next to the WAV file (same folder); it
 * references the WAV by file name and syncs a green speaking outline plus the
 * event log from the recorded speaking events.
 */
export function buildPlayerHtml(session: PlayerSession): string {
	const intervals = speakingIntervals(session.events, session.durationMs)
	const hasAvatar = (p: PlayerParticipant) => Boolean(p.avatarUrl)
	const cards = session.participants
		.map(p => {
			const ranges = intervals.get(p.id) ?? []
			const totalMs = ranges.reduce((sum, [s, e]) => sum + (e - s), 0)
			const avatar = hasAvatar(p)
				? `<img class="avatar" src="${escapeHtml(p.avatarUrl ?? '')}" alt="">`
				: `<div class="avatar fallback">${escapeHtml(p.name.slice(0, 1).toUpperCase())}</div>`
			return `<article class="card" data-user="${escapeHtml(p.id)}">
                ${avatar}
                <div class="who"><strong>${escapeHtml(p.name)}</strong>
                <span>@${escapeHtml(p.username)}</span>
                <span class="talk">${ranges.length} trechos · ${formatClock(totalMs)}</span></div>
            </article>`
		})
		.join('')
	const log = [...session.events]
		.sort((a, b) => a.atMs - b.atMs)
		.map(event => {
			const person = session.participants.find(p => p.id === event.userId)
			const name = person ? person.name : event.userId
			return `<li><time>${formatClock(event.atMs)}</time> ${escapeHtml(name)} ${
				event.speaking ? 'começou a falar' : 'parou de falar'
			}</li>`
		})
		.join('')
	const intervalData: Record<string, Array<[number, number]>> = {}
	for (const [userId, ranges] of intervals) intervalData[userId] = ranges

	return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(session.title)}</title>
<style>
  body { font-family: system-ui, sans-serif; background: #111214; color: #f2f3f5; margin: 0; padding: 20px; }
  main { max-width: 860px; margin: 0 auto; }
  audio { width: 100%; margin: 16px 0; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
  .card { display: flex; gap: 12px; align-items: center; background: #1e1f22; border: 2px solid #2b2d31; border-radius: 12px; padding: 12px; }
  .card.speaking { border-color: #23a559; box-shadow: 0 0 0 2px rgba(35,165,89,.35); }
  .avatar { width: 48px; height: 48px; border-radius: 50%; object-fit: cover; background: #5865f2; flex: none; }
  .avatar.fallback { display: grid; place-items: center; font-weight: 700; color: #fff; }
  .who { display: grid; gap: 2px; min-width: 0; }
  .who span { color: #b5bac1; font-size: 13px; }
  .meta { color: #b5bac1; font-size: 14px; }
  ol { color: #dbdee1; line-height: 1.6; }
  time { color: #949ba4; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(session.title)}</h1>
  <p class="meta">${formatClock(session.durationMs)} · ${session.sampleRate} Hz · ${session.channels} canal(is) · ${
		session.mixed ? 'gravação mixada' : 'faixas separadas'
  }</p>
  <audio id="player" controls preload="metadata" src="${escapeHtml(session.wavFileName)}"></audio>
  <section class="grid">${cards}</section>
  <h2>Eventos de fala</h2>
  <ol>${log || '<li>Nenhum evento de fala registrado.</li>'}</ol>
</main>
<script>
  var intervals = ${JSON.stringify(intervalData)};
  var audio = document.getElementById('player');
  function sync() {
    var t = audio.currentTime * 1000;
    document.querySelectorAll('.card').forEach(function (card) {
      var ranges = intervals[card.dataset.user] || [];
      var speaking = ranges.some(function (range) { return t >= range[0] && t < range[1]; });
      card.classList.toggle('speaking', speaking);
    });
  }
  audio.addEventListener('timeupdate', sync);
  audio.addEventListener('play', sync);
</script>
</body>
</html>
`
}
