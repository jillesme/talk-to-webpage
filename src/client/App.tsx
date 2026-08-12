import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useVoiceAgent } from '@cloudflare/voice/react';
import { AURA_2_VOICES, type Aura2Voice } from '../voice/aura-voices.ts';
import type { BrowserView, SessionResponse } from '../browser/types.ts';

interface ApiError {
	error?: string;
	message?: string;
}

interface AssistantTurn {
	turnId: string;
	steps: string[];
}

interface DisplayMessage {
	key: string;
	role: 'user' | 'assistant';
	text: string;
}

function statusLabel(status: string, callStarted: boolean, launching: boolean): string {
	if (launching) return 'Opening website…';
	if (!callStarted) return 'Ready to start';
	switch (status) {
		case 'listening': return 'Listening…';
		case 'thinking': return 'Thinking…';
		case 'acting': return 'Using the browser…';
		case 'speaking': return 'Speaking…';
		default: return 'Connecting voice…';
	}
}

export default function App() {
	const [url, setUrl] = useState('https://jilles.me/');
	const [session, setSession] = useState<SessionResponse | null>(null);
	/** First screenshot delivered with the session response, so it needs no fetch. */
	const [preview, setPreview] = useState<{ viewVersion: number; dataUrl: string } | null>(null);
	const [launching, setLaunching] = useState(false);
	const [pendingUrl, setPendingUrl] = useState<string | null>(null);
	const [viewReady, setViewReady] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [callStarted, setCallStarted] = useState(false);
	const [browserActing, setBrowserActing] = useState(false);
	const [assistantTurns, setAssistantTurns] = useState<AssistantTurn[]>([]);
	const [selectedVoice, setSelectedVoice] = useState<Aura2Voice>('luna');
	const messagesRef = useRef<HTMLDivElement>(null);

	const voice = useVoiceAgent({
		agent: 'WebsiteVoiceAgent',
		name: session?.id ?? 'inactive',
		enabled: Boolean(session),
		silenceDurationMs: 600,
	});

	useEffect(() => {
		const message = voice.lastCustomMessage as Record<string, unknown> | null;
		if (message?.type === 'assistantSteps' && typeof message.turnId === 'string' && Array.isArray(message.steps)) {
			const steps = message.steps.filter((step): step is string => typeof step === 'string' && step.trim().length > 0);
			setAssistantTurns((current) => {
				const turn = { turnId: message.turnId as string, steps };
				return current.some((item) => item.turnId === turn.turnId)
					? current.map((item) => item.turnId === turn.turnId ? turn : item)
					: [...current, turn];
			});
			return;
		}
		if (message?.type !== 'browserView' || typeof message.viewVersion !== 'number') return;
		const view = message as unknown as Partial<BrowserView>;
		setBrowserActing(view.status === 'acting');
		setSession((current) => current ? {
			...current,
			title: view.title ?? current.title,
			url: view.url ?? current.url,
			viewVersion: view.viewVersion!,
			status: view.status ?? current.status,
			recovered: view.recovered,
			expiresAt: view.expiresAt ?? current.expiresAt,
		} : current);
	}, [voice.lastCustomMessage]);

	useEffect(() => {
		if (!session || !voice.connected) return;
		voice.sendJSON({ type: 'setVoice', speaker: selectedVoice });
	}, [session?.id, voice.connected, selectedVoice]);

	useEffect(() => {
		if (!voice.error) return;
		setCallStarted(false);
		voice.endCall();
	}, [voice.error]);

	useLayoutEffect(() => {
		const messages = messagesRef.current;
		if (messages) messages.scrollTop = messages.scrollHeight;
	}, [voice.transcript, voice.interimTranscript, assistantTurns]);

	async function openWebsite(event: FormEvent) {
		event.preventDefault();
		setPendingUrl(url);
		setViewReady(false);
		setLaunching(true);
		setError(null);
		try {
			const response = await fetch('/api/sessions', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ url }),
			});
			const payload = await response.json() as SessionResponse & ApiError;
			if (!response.ok) throw new Error(payload.message || 'The website could not be opened.');
			setAssistantTurns([]);
			const { preview: inlinePreview, ...view } = payload;
			setPreview(inlinePreview ? { viewVersion: view.viewVersion, dataUrl: inlinePreview } : null);
			setSession(view);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : 'The website could not be opened.');
		} finally {
			setLaunching(false);
		}
	}

	async function startCall() {
		setError(null);
		try {
			await voice.startCall();
			setCallStarted(true);
		} catch (cause) {
			setCallStarted(false);
			setError(cause instanceof Error ? cause.message : 'Microphone access could not be started.');
		}
	}

	function endCall() {
		voice.endCall();
		setCallStarted(false);
	}

	function closeSession() {
		if (!session) return;
		voice.endCall();
		setCallStarted(false);
		// The teardown request does not gate the UI returning to the launcher.
		void fetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: 'DELETE' }).catch(() => undefined);
		setSession(null);
		setPreview(null);
		setPendingUrl(null);
		setViewReady(false);
		setError(null);
		setBrowserActing(false);
		setAssistantTurns([]);
	}

	if (!session && !launching) {
		return (
			<main className="landing-shell">
				<section className="landing-card">
					<div className="brand-mark" aria-hidden="true">↗</div>
					<p className="eyebrow">Voice-first web navigation</p>
					<h1>Talk to Website</h1>
					<p className="lede">Open a public webpage in a remote browser, then follow links using only your voice.</p>
					<form onSubmit={openWebsite} className="launcher">
						<label htmlFor="website-url">Website URL</label>
						<div className="launcher-row">
							<input
								id="website-url"
								type="url"
								value={url}
								onChange={(event) => setUrl(event.target.value)}
								placeholder="https://example.com"
								required
								autoFocus
							/>
							<button className="nb-button primary" type="submit">Open website</button>
						</div>
					</form>
					{error && <div className="error-banner" role="alert">{error}</div>}
					<p className="notice">Public websites only. The site is opened by a remote automated browser.</p>
				</section>
			</main>
		);
	}

	const combinedError = error || voice.error;
	const lastTranscriptMessage = voice.transcript.at(-1);
	const isThinking = callStarted && !combinedError && !browserActing && (
		voice.status === 'thinking' ||
		(lastTranscriptMessage?.role === 'user' && !voice.interimTranscript)
	);
	const displayedVoiceStatus = browserActing ? 'acting' : isThinking ? 'thinking' : voice.status;
	const displayMessages: DisplayMessage[] = [];
	let assistantTurnIndex = 0;
	for (const [messageIndex, message] of voice.transcript.entries()) {
		if (message.role === 'user') {
			displayMessages.push({ key: `voice-${messageIndex}`, role: 'user', text: message.text });
			continue;
		}
		const segmentedTurn = assistantTurns[assistantTurnIndex++];
		if (segmentedTurn?.steps.length) {
			for (const [stepIndex, text] of segmentedTurn.steps.entries()) {
				displayMessages.push({ key: `${segmentedTurn.turnId}-${stepIndex}`, role: 'assistant', text });
			}
		} else {
			displayMessages.push({ key: `voice-${messageIndex}`, role: 'assistant', text: message.text });
		}
	}
	for (; assistantTurnIndex < assistantTurns.length; assistantTurnIndex++) {
		const turn = assistantTurns[assistantTurnIndex];
		for (const [stepIndex, text] of turn.steps.entries()) {
			displayMessages.push({ key: `${turn.turnId}-${stepIndex}`, role: 'assistant', text });
		}
	}
	const displayedUrl = session?.url ?? pendingUrl ?? url;
	const displayedTitle = session?.title || (launching ? 'Opening website…' : 'Loading website');
	const showViewportLoader = !session || !viewReady;
	return (
		<main className="app-shell">
			<header className="topbar">
				<div className="wordmark"><span>↗</span> Talk to Website</div>
				{session && <button className="text-button" onClick={closeSession}>Close session</button>}
			</header>
			<div className="workspace">
				<section className="browser-card" aria-label="Remote website">
					<div className="browser-toolbar">
						<div className="traffic-lights" aria-hidden="true"><i /><i /><i /></div>
						<div className="address">
							<strong>{displayedTitle}</strong>
							<span>{displayedUrl}</span>
						</div>
						<span className="remote-pill">REMOTE</span>
					</div>
					<div className="viewport">
						{session && (
							<img
								key={session.viewVersion}
								src={preview?.viewVersion === session.viewVersion
									? preview.dataUrl
									: `/api/sessions/${encodeURIComponent(session.id)}/screenshot?v=${session.viewVersion}`}
								alt={`Remote browser view of ${session.title || session.url}`}
								onLoad={() => setViewReady(true)}
								onError={() => setViewReady(true)}
							/>
						)}
						{showViewportLoader && (
							<div className="viewport-loading" role="status" aria-live="polite">
								<span className="spinner-lg" aria-hidden="true" />
								<strong>Opening website</strong>
								<span className="loading-url">{displayedUrl}</span>
								<div className="loading-bar" aria-hidden="true"><i /></div>
								<p className="loading-note">Starting a remote browser and capturing the first view…</p>
							</div>
						)}
						{browserActing && (
							<div className="browser-working" role="status" aria-live="polite">
								<span className="working-spinner" aria-hidden="true" />
								<div>
									<strong>Interacting with browser</strong>
									<span>Performing a safe page action…</span>
								</div>
							</div>
						)}
					</div>
				</section>

				<aside className="voice-card">
					<div className="voice-heading">
						<div>
							<p className="eyebrow">Voice session</p>
							<h2>{statusLabel(displayedVoiceStatus, callStarted, launching)}</h2>
						</div>
						<span className={`status-dot ${callStarted ? displayedVoiceStatus : 'idle'}`} />
					</div>

					<div className="meter" aria-label={`Microphone level ${Math.round(voice.audioLevel * 100)} percent`}>
						<span style={{ width: `${Math.max(3, voice.audioLevel * 100)}%` }} />
					</div>

					<div className="voice-selector">
						<label htmlFor="voice-speaker">Voice</label>
						<select
							id="voice-speaker"
							value={selectedVoice}
							onChange={(event) => setSelectedVoice(event.target.value as Aura2Voice)}
							disabled={voice.status === 'speaking'}
						>
							{AURA_2_VOICES.map((speaker) => (
								<option value={speaker} key={speaker}>{speaker.charAt(0).toUpperCase() + speaker.slice(1)}</option>
							))}
						</select>
					</div>

					{isThinking && (
						<div className="thinking-indicator" role="status" aria-live="polite">
							<span className="thinking-dots" aria-hidden="true"><i /><i /><i /></span>
							Thinking about what to do…
						</div>
					)}

					{combinedError && <div className="error-banner" role="alert">{combinedError}</div>}

					<div className="call-controls">
						{callStarted ? (
							<button className="nb-button danger call-button" onClick={endCall}><span>■</span> Stop</button>
						) : (
							<button className="nb-button primary call-button" onClick={startCall} disabled={!voice.connected}><span>●</span> Start</button>
						)}
						<button className="nb-button mute-button" onClick={voice.toggleMute} disabled={!callStarted}>
							{voice.isMuted ? 'Unmute' : 'Mute'}
						</button>
					</div>

					<p className="voice-hint">
						{launching
							? 'The voice session becomes available as soon as the page is loaded.'
							: callStarted
								? 'Speak naturally. A brief pause ends your turn.'
								: 'Start once, then keep talking hands-free.'}
					</p>

					<section className="transcript" aria-live="polite">
						<div className="transcript-title"><h3>Transcript</h3><span>READ ONLY</span></div>
						<div className="messages" ref={messagesRef}>
							{voice.transcript.length === 0 && !voice.interimTranscript && (
								<p className="empty-message">Ask to navigate any link, scroll up or down or read the content.</p>
							)}
							{displayMessages.map((message) => (
								<div className={`message ${message.role}`} key={message.key}>
									<span>{message.role === 'user' ? 'You' : 'Assistant'}</span>
									<p>{message.text}</p>
								</div>
							))}
							{voice.interimTranscript && (
								<div className="message user interim"><span>Listening</span><p>{voice.interimTranscript}</p></div>
							)}
						</div>
					</section>
				</aside>
			</div>
		</main>
	);
}
