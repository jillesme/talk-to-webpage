import type { BrowserWorker } from '@cloudflare/puppeteer';
import type { BrowserSession } from './browser-session.ts';
import type { WebsiteVoiceAgent } from '../voice/website-voice-agent.ts';

export interface AppEnv {
	AI: Ai;
	BROWSER: BrowserWorker;
	/** Optional Flue provider/model ID; defaults to public Workers AI Kimi K2.6. */
	BROWSER_ASSISTANT_MODEL?: string;
	BrowserSession: DurableObjectNamespace<BrowserSession>;
	WebsiteVoiceAgent: DurableObjectNamespace<WebsiteVoiceAgent>;
}

export type BrowserViewStatus = 'ready' | 'acting' | 'error' | 'closed';
export type ScrollDirection = 'up' | 'down';
export type ReadPageMode = 'start' | 'continue';

export interface BrowserView {
	title: string;
	url: string;
	viewVersion: number;
	status: BrowserViewStatus;
	recovered?: boolean;
	expiresAt: string;
}

export interface PageLink {
	id: string;
	name: string;
	context?: string;
}

export interface PageInspection {
	pageVersion: number;
	title: string;
	url: string;
	links: PageLink[];
	truncated: boolean;
}

/**
 * One round trip that answers both questions a caller has about the page: the
 * view the UI renders and the link inventory the model reasons over.
 */
export interface PageSnapshot {
	view: BrowserView;
	inspection: PageInspection;
}

export interface BrowserActionResult extends BrowserView {
	ok: boolean;
	clickedName?: string;
	backMethod?: 'native' | 'history';
	errorCode?: string;
	message?: string;
}

export interface BrowserScrollResult extends BrowserActionResult {
	direction?: ScrollDirection;
	moved?: boolean;
	atTop?: boolean;
	atBottom?: boolean;
}

export interface PageReadResult extends BrowserActionResult {
	text?: string;
	hasMore?: boolean;
}

export interface SessionResponse extends BrowserView {
	id: string;
	/**
	 * The first screenshot as a `data:` URL. Inlined with the session response so
	 * the initial paint does not need a second request for the same bytes.
	 */
	preview?: string;
}
