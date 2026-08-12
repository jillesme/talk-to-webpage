import { Agent, type Connection, type WSMessage } from 'agents';
import {
	withVoice,
	WorkersAIFluxSTT,
	WorkersAITTS,
	type VoiceTurnContext,
} from '@cloudflare/voice';
import { getAgentInstance, init } from '@flue/runtime';
import { BrowserAssistant } from '../agents/browser-assistant.ts';
import { isAura2Voice } from './aura-voices.ts';
import type {
	AppEnv,
	BrowserActionResult,
	BrowserScrollResult,
	BrowserView,
	PageReadResult,
	ReadPageMode,
	ScrollDirection,
} from '../browser/types.ts';

const VoiceAgent = withVoice(Agent, { historyLimit: 20, maxMessageCount: 200 });

function normalizeCommand(transcript: string): string {
	return transcript
		.toLowerCase()
		.replace(/[^a-z\s]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/^please /, '')
		.replace(/ please$/, '');
}

function isDirectBackCommand(transcript: string): boolean {
	return new Set([
		'back',
		'go back',
		'navigate back',
		'previous page',
		'go to the previous page',
		'return to the previous page',
	]).has(normalizeCommand(transcript));
}

function directScrollDirection(transcript: string): ScrollDirection | undefined {
	const command = normalizeCommand(transcript);
	if (new Set(['scroll down', 'scroll page down', 'page down']).has(command)) return 'down';
	if (new Set(['scroll up', 'scroll page up', 'page up']).has(command)) return 'up';
	return undefined;
}

function directReadMode(transcript: string): ReadPageMode | undefined {
	const command = normalizeCommand(transcript);
	if (new Set([
		'read it to me',
		'read this to me',
		'read the page to me',
		'read this page to me',
		'read the page',
		'read this page',
	]).has(command)) return 'start';
	if (new Set(['continue reading', 'keep reading', 'read more']).has(command)) return 'continue';
	return undefined;
}

function spokenReading(result: PageReadResult): string {
	if (!result.text) return result.message || 'I have reached the end of the page.';
	const content = /[.!?]$/.test(result.text) ? result.text : `${result.text}.`;
	return result.hasMore ? `${content} There is more. Say continue reading when you are ready.` : content;
}

function isBrowserView(value: unknown): value is BrowserView {
	if (!value || typeof value !== 'object') return false;
	const candidate = value as Partial<BrowserView>;
	return typeof candidate.title === 'string' &&
		typeof candidate.url === 'string' &&
		typeof candidate.viewVersion === 'number' &&
		typeof candidate.status === 'string' &&
		typeof candidate.expiresAt === 'string';
}

function isReadAloud(value: unknown): value is { text: string; hasMore: boolean } {
	if (!value || typeof value !== 'object') return false;
	const candidate = value as { text?: unknown; hasMore?: unknown };
	return typeof candidate.text === 'string' && typeof candidate.hasMore === 'boolean';
}

export class WebsiteVoiceAgent extends VoiceAgent<AppEnv> {
	transcriber = new WorkersAIFluxSTT(this.env.AI, {
		keyterms: ['TanStack', 'TanStack Start', 'server functions'],
		eotThreshold: 0.6,
		eotTimeoutMs: 900,
	});
	tts = new WorkersAITTS(this.env.AI, {
		model: '@cf/deepgram/aura-2-en',
		speaker: 'luna',
	});

	onMessage(_connection: Connection, message: WSMessage): void {
		if (typeof message !== 'string') return;
		try {
			const data = JSON.parse(message) as { type?: unknown; speaker?: unknown };
			if (data.type !== 'setVoice' || !isAura2Voice(data.speaker)) return;
			this.tts = new WorkersAITTS(this.env.AI, {
				model: '@cf/deepgram/aura-2-en',
				speaker: data.speaker,
			});
		} catch {
			// Ignore malformed application messages; voice protocol errors are
			// handled by the withVoice wrapper before they reach this hook.
		}
	}

	/**
	 * The last view this agent saw. Browser state only changes through this
	 * agent's own actions, so progress can be reported to the client without
	 * spending a round trip on the session first.
	 */
	#lastView?: BrowserView;

	async beforeCallStart(_connection: Connection): Promise<boolean> {
		try {
			this.#lastView = await this.env.BrowserSession.getByName(this.name).getMetadata();
			return true;
		} catch {
			return false;
		}
	}

	onCallStart(_connection: Connection): void {
		// Materialize the assistant's Durable Object while the caller is still
		// speaking their first request, so the first turn does not pay its cold
		// start. A lookup costs no model call and cannot fail the call.
		try {
			void getAgentInstance(BrowserAssistant, this.name).catch(() => undefined);
		} catch {
			// Warming is best effort only.
		}
	}

	/** Report browser progress from the cached view, without a session round trip. */
	#sendActing(connection: Connection): void {
		if (!this.#lastView) return;
		connection.send(JSON.stringify({ type: 'browserView', ...this.#lastView, status: 'acting' }));
	}

	#publishView(connection: Connection, view: BrowserView, status: BrowserView['status']): void {
		this.#lastView = {
			title: view.title,
			url: view.url,
			viewVersion: view.viewVersion,
			status,
			recovered: view.recovered,
			expiresAt: view.expiresAt,
		};
		// Only browser metadata crosses to the UI. Tool-only fields such as
		// extracted reading text stay in the voice response stream.
		connection.send(JSON.stringify({ type: 'browserView', ...this.#lastView }));
	}

	async onTurn(transcript: string, context: VoiceTurnContext): Promise<string | ReadableStream<string>> {
		const session = this.env.BrowserSession.getByName(this.name);
		try {
			if (isDirectBackCommand(transcript)) {
				this.#sendActing(context.connection);
				// goBack itself refuses expired or closed sessions, so this path spends
				// neither a model call nor a metadata round trip.
				const result = await session.goBack(crypto.randomUUID()) as BrowserActionResult;
				this.#publishView(context.connection, result, result.ok ? 'ready' : 'error');
				return result.ok
					? 'Done. I went back to the previous page.'
					: result.message || 'There is no previous page.';
			}

			const scrollDirection = directScrollDirection(transcript);
			if (scrollDirection) {
				this.#sendActing(context.connection);
				const result = await session.scroll(crypto.randomUUID(), scrollDirection) as BrowserScrollResult;
				this.#publishView(context.connection, result, result.ok ? 'ready' : 'error');
				return result.message || (result.ok ? `Done. I scrolled ${scrollDirection}.` : 'I could not scroll the page.');
			}

			const readMode = directReadMode(transcript);
			if (readMode) {
				this.#sendActing(context.connection);
				const result = await session.readPage(crypto.randomUUID(), readMode) as PageReadResult;
				this.#publishView(context.connection, result, result.ok ? 'ready' : 'error');
				return result.ok ? spokenReading(result) : result.message || 'I could not read this page.';
			}

			// One round trip both refuses turns for expired browser capabilities
			// before spending a model call and loads the inventory for the prompt.
			const { view, inspection } = await session.getPageInspection();
			if (view.viewVersion !== this.#lastView?.viewVersion) {
				// A recovered browser re-rendered the page: refresh the client's view.
				this.#publishView(context.connection, view, view.status);
			}
			this.#lastView = view;
			const assistant = init(BrowserAssistant, { id: this.name });
			const receipt = await assistant.dispatch(JSON.stringify({
				userVoiceRequest: transcript,
				currentPage: inspection,
			}));
			const turnId = crypto.randomUUID();

			return new ReadableStream<string>({
				start: async (controller) => {
					const assistantSteps: string[] = [];
					let responseMessageId: string | null = null;
					let pendingStep = '';
					let streamedText = false;
					let closed = false;
					const close = () => {
						if (closed) return;
						closed = true;
						controller.close();
					};
					const publishStep = () => {
						const text = pendingStep.trim();
						pendingStep = '';
						if (!text) return;
						assistantSteps.push(text);
						context.connection.send(JSON.stringify({ type: 'assistantSteps', turnId, steps: assistantSteps }));
					};

					try {
						const reply = await assistant.read(receipt, {
							signal: context.signal,
							onEvent: (chunk) => {
								if (chunk.type === 'message-started' && chunk.submissionId === receipt.submissionId) {
									responseMessageId = chunk.messageId;
								} else if (chunk.type === 'message-delta' && chunk.messageId === responseMessageId && chunk.kind === 'text') {
									pendingStep += chunk.delta;
									const spokenDelta = streamedText ? chunk.delta : chunk.delta.replace(/^\s+/, '');
									if (spokenDelta) {
										streamedText = true;
										controller.enqueue(spokenDelta);
									}
								} else if (chunk.type === 'tool-input' && chunk.messageId === responseMessageId) {
									publishStep();
									// A tool call is starting: show the browser as busy right
									// away instead of after the tool's first round trip.
									this.#sendActing(context.connection);
								} else if (chunk.type === 'data-part' && chunk.messageId === responseMessageId && chunk.name === 'browserView' && isBrowserView(chunk.data)) {
									this.#publishView(context.connection, chunk.data, chunk.data.status);
									const readAloud = (chunk.data as BrowserView & { readAloud?: unknown }).readAloud;
									if (isReadAloud(readAloud) && readAloud.text) {
										streamedText = true;
										controller.enqueue(readAloud.text);
									}
								}
							},
						});
						publishStep();
						if (assistantSteps.length === 0 && reply.text.trim()) {
							assistantSteps.push(reply.text.trim());
							context.connection.send(JSON.stringify({ type: 'assistantSteps', turnId, steps: assistantSteps }));
						}
						const latest = (reply.data.browserView ?? []).at(-1);
						if (isBrowserView(latest)) {
							this.#publishView(context.connection, latest, latest.status);
						}
						if (!streamedText) controller.enqueue(reply.text.trim() || 'I could not complete that request.');
						close();
					} catch (error) {
						if (context.signal.aborted) {
							close();
							return;
						}
						console.error('Voice turn failed', error);
						try {
							const view = await session.getMetadata();
							this.#publishView(context.connection, view, 'error');
						} catch {
							// The session itself is unavailable; the spoken error handles that case.
						}
						const message = error instanceof Error ? error.message : '';
						controller.enqueue(message.includes('SESSION_EXPIRED') || message.includes('SESSION_NOT_FOUND')
							? 'This browser session has expired. Please open the website again.'
							: 'I could not control the browser just now. Please try again.');
						close();
					}
				},
			});
		} catch (error) {
			if (context.signal.aborted) throw error;
			const message = error instanceof Error ? error.message : '';
			return message.includes('SESSION_EXPIRED') || message.includes('SESSION_NOT_FOUND')
				? 'This browser session has expired. Please open the website again.'
				: 'I could not control the browser just now. Please try again.';
		}
	}
}
