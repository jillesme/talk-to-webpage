import { Buffer } from 'node:buffer';
import { DurableObject } from 'cloudflare:workers';
import puppeteer, {
	type Browser,
	type ElementHandle,
	type JSHandle,
	type Page,
} from '@cloudflare/puppeteer';
import readabilitySource from '@mozilla/readability/Readability.js?raw';
import type {
	AppEnv,
	BrowserActionResult,
	BrowserScrollResult,
	BrowserView,
	PageInspection,
	PageLink,
	PageReadResult,
	PageSnapshot,
	ReadPageMode,
	ScrollDirection,
	SessionResponse,
} from './types.ts';
import { UrlPolicyError, validateSafeUrl } from './url-policy.ts';

const SESSION_TTL_MS = 10 * 60 * 1_000;
const MAX_LINKS = 40;
const SCREENSHOT_KEY = 'screenshot';
const STATE_KEY = 'state';
/**
 * The expiry alarm is armed this far behind the sliding expiry, so a burst of
 * actions does not rewrite it on every single one. It can only ever reclaim the
 * browser late — `assertOpen` is what refuses an expired session.
 */
const ALARM_SLACK_MS = 30_000;
/** Above this the inlined first screenshot costs more than the round trip it saves. */
const MAX_INLINE_PREVIEW_BYTES = 256 * 1_024;
const READ_CHUNK_CHARS = 1_800;
const MAX_READABLE_CONTENT_CHARS = 100_000;
const READABILITY_EXPRESSION = `(() => {
${readabilitySource}
	const normalize = (value) => (value || '').replace(/\\s+/g, ' ').trim();
	let article = null;
	try {
		article = new Readability(document.cloneNode(true), { maxElemsToParse: 30_000 }).parse();
	} catch {
		// Very large or unusual documents fall back to their semantic main region.
	}
	const fallback = document.querySelector('main, [role="main"]') || document.querySelector('article') || document.body;
	const title = normalize(article?.title || document.title);
	const byline = normalize(article?.byline);
	const body = normalize(article?.textContent || fallback?.innerText || '');
	const parts = [];
	if (title && !body.toLocaleLowerCase().startsWith(title.toLocaleLowerCase())) parts.push(title);
	if (byline) parts.push(/^by\\s/i.test(byline) ? byline : 'By ' + byline);
	if (body) parts.push(body);
	return { title, text: parts.join('. ').slice(0, ${MAX_READABLE_CONTENT_CHARS}) };
})()`;

interface StoredState {
	sessionId?: string;
	title: string;
	url: string;
	viewVersion: number;
	status: 'ready' | 'closed';
	scrollY?: number;
	history: string[];
	expiresAt: string;
	actions: Array<{ id: string; result: unknown }>;
	inspection?: PageInspection;
	/** The inspected links behind `inspection`, kept so a click needs no rescan. */
	inspectedLinks?: InspectedLink[];
	reading?: { url: string; fingerprint: string; offset: number };
}

interface InspectedLink extends PageLink {
	domIndex: number;
	href: string;
}

interface ExtractedReadableContent {
	title: string;
	text: string;
}

function takeReadingChunk(text: string, requestedOffset: number): { text: string; nextOffset: number; hasMore: boolean } {
	let offset = Math.max(0, requestedOffset);
	while (offset < text.length && /\s/.test(text[offset])) offset++;
	if (offset >= text.length) return { text: '', nextOffset: text.length, hasMore: false };

	const limit = Math.min(text.length, offset + READ_CHUNK_CHARS);
	let end = limit;
	if (limit < text.length) {
		const candidate = text.slice(offset, limit);
		const minimumBoundary = Math.floor(candidate.length * 0.6);
		for (const match of candidate.matchAll(/[.!?](?=\s)/g)) {
			if (match.index !== undefined && match.index >= minimumBoundary) end = offset + match.index + 1;
		}
		if (end === limit) {
			const whitespace = candidate.lastIndexOf(' ');
			if (whitespace >= minimumBoundary) end = offset + whitespace;
		}
	}
	let nextOffset = end;
	while (nextOffset < text.length && /\s/.test(text[nextOffset])) nextOffset++;
	return { text: text.slice(offset, end).trim(), nextOffset, hasMore: nextOffset < text.length };
}

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export class BrowserSession extends DurableObject<AppEnv> {
	private state?: StoredState;
	private browser?: Browser;
	private page?: Page;
	private configuredPage?: Page;
	private popupGuardedBrowser?: Browser;
	private screenshot?: ArrayBuffer;
	private screenshotDirty = false;
	private alarmAt?: number;
	private actionQueue: Promise<void> = Promise.resolve();
	private blockedNavigation?: string;
	private validationCache = new Map<string, Promise<string>>();

	constructor(ctx: DurableObjectState, env: AppEnv) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			const [state, alarm] = await Promise.all([
				ctx.storage.get<StoredState>(STATE_KEY),
				ctx.storage.getAlarm(),
			]);
			this.state = state;
			this.alarmAt = alarm ?? undefined;
		});
	}

	async createAndNavigate(input: string): Promise<Omit<SessionResponse, 'id'>> {
		return this.serialized(async () => {
			if (this.state && this.state.status !== 'closed') {
				throw new Error('SESSION_EXISTS');
			}
			// The DNS-based policy check and acquiring a remote browser are both
			// network round trips that do not depend on each other, so they run
			// together and only the navigation waits for the verdict.
			const launching = puppeteer.launch(this.env.BROWSER, { keep_alive: SESSION_TTL_MS });
			launching.catch(() => undefined);
			let url: string;
			try {
				url = await this.validateUrl(input);
			} catch (error) {
				void launching.then((browser) => browser.close()).catch(() => undefined);
				throw error;
			}
			this.browser = await launching;
			this.state = {
				sessionId: this.browser.sessionId(),
				title: '',
				url,
				viewVersion: 0,
				status: 'ready',
				scrollY: 0,
				history: [],
				expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
				actions: [],
			};
			await this.withPage(async (page) => {
				await this.navigate(page, url);
				await this.commitView(page);
			}, false);
			await this.persist();
			return { ...this.view(), ...this.inlinePreview() };
		});
	}

	async getMetadata(): Promise<BrowserView> {
		this.assertOpen();
		return this.view();
	}

	async getScreenshot(): Promise<ArrayBuffer> {
		this.assertOpen();
		if (this.screenshot) return this.screenshot;
		const screenshot = await this.ctx.storage.get<ArrayBuffer>(SCREENSHOT_KEY);
		if (!screenshot) throw new Error('SCREENSHOT_NOT_READY');
		this.screenshot = screenshot;
		return screenshot;
	}

	async getPageInspection(): Promise<PageSnapshot> {
		this.assertOpen();
		// Navigation already captured the inventory for this version, so the common
		// case answers from memory without touching the remote browser at all.
		if (this.state!.inspection?.pageVersion === this.state!.viewVersion) {
			return { view: this.view(), inspection: this.state!.inspection };
		}

		await this.serialized(async () => {
			await this.withPage(async (page, recovered) => {
				if (recovered) {
					await this.commitView(page, true);
					return;
				}
				await this.captureInspection(page, this.state!.viewVersion);
			});
			await this.persist();
		});
		return { view: this.view(), inspection: this.state!.inspection! };
	}

	async findLinks(_actionId: string): Promise<PageSnapshot> {
		return this.getPageInspection();
	}

	async clickLink(actionId: string, linkId: string, expectedPageVersion: number): Promise<BrowserActionResult> {
		return this.serialized(async () => {
			const previous = this.completedAction(actionId);
			if (previous) return previous as BrowserActionResult;
			this.assertOpen();
			if (expectedPageVersion !== this.state!.viewVersion) {
				return this.fail('STALE_PAGE', 'The page changed. I need to inspect its links again.');
			}
			const inventory = this.state!.inspectedLinks?.find((link) => link.id === linkId);
			if (!inventory) {
				return this.fail('LINK_NOT_FOUND', 'That link is no longer available on this page.');
			}

			let result!: BrowserActionResult;
			await this.withPage(async (page, recovered) => {
				if (recovered && expectedPageVersion !== this.state!.viewVersion) {
					result = this.fail('STALE_PAGE', 'The browser recovered and the page must be inspected again.');
					return;
				}
				// The inventory was captured for this exact page version, so reuse it
				// instead of rescanning every anchor. Resolving the anchor re-checks the
				// href in the page, and the policy check below still gates the click.
				const before = page.url();
				const [, anchorHandle] = await Promise.all([
					this.validateUrl(inventory.href),
					page.evaluateHandle((index, href) => {
						const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'));
						const matches = (candidate: HTMLAnchorElement | undefined) =>
							candidate !== undefined && candidate.href.slice(0, 500) === href;
						const anchor = matches(anchors[index]) ? anchors[index] : anchors.find(matches);
						if (!anchor) return null;
						anchor.removeAttribute('target');
						return anchor;
					}, inventory.domIndex, inventory.href) as Promise<JSHandle<HTMLAnchorElement | null>>,
				]);
				const handle = anchorHandle.asElement() as ElementHandle<HTMLAnchorElement> | null;
				if (!handle) {
					result = this.fail('LINK_NOT_FOUND', 'That link changed before I could follow it.');
					return;
				}
				const navigation = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => null);
				const urlChanged = page.waitForFunction(
					(previousUrl) => window.location.href !== previousUrl,
					{ polling: 50, timeout: 1_200 },
					before,
				).catch(() => null);
				await handle.click();
				await Promise.race([navigation, urlChanged, delay(1_200)]);
				await this.settlePage(page);
				if (this.blockedNavigation) {
					result = this.fail('BLOCKED_URL', this.blockedNavigation);
					this.blockedNavigation = undefined;
					return;
				}
				const after = page.url();
				if (before !== after) this.pushHistory(before);
				await this.commitView(page, recovered);
				result = { ok: true, ...this.view(recovered), clickedName: inventory.name };
			});
			this.rememberAction(actionId, result);
			await this.persist();
			return result;
		});
	}

	async goBack(actionId: string): Promise<BrowserActionResult> {
		return this.serialized(async () => {
			const previous = this.completedAction(actionId);
			if (previous) return previous as BrowserActionResult;
			this.assertOpen();
			if (this.state!.history.length === 0) {
				const result = this.fail('NO_HISTORY', 'There is no previous page.');
				this.rememberAction(actionId, result);
				await this.persist();
				return result;
			}

			let result!: BrowserActionResult;
			await this.withPage(async (page, recovered) => {
				const fallback = this.state!.history.at(-1)!;
				const before = page.url();
				let backMethod: 'native' | 'history' = 'native';
				if (!recovered) {
					await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => null);
					await this.settlePage(page);
				}
				if (recovered || page.url() === before) {
					backMethod = 'history';
					await this.navigate(page, fallback);
				}
				this.state!.history.pop();
				await this.commitView(page, recovered);
				result = { ok: true, ...this.view(recovered), backMethod };
			});
			this.rememberAction(actionId, result);
			await this.persist();
			return result;
		});
	}

	async scroll(actionId: string, direction: ScrollDirection): Promise<BrowserScrollResult> {
		return this.serialized(async () => {
			const previous = this.completedAction(actionId);
			if (previous) return previous as BrowserScrollResult;
			this.assertOpen();

			let result!: BrowserScrollResult;
			await this.withPage(async (page, recovered) => {
				const position = await page.evaluate((scrollDirection) => {
					const root = (document.scrollingElement ?? document.documentElement) as HTMLElement;
					const before = root.scrollTop;
					const maximum = Math.max(0, root.scrollHeight - window.innerHeight);
					const target = Math.max(0, Math.min(maximum, before + (scrollDirection === 'down' ? 1 : -1) * window.innerHeight));

					// A site's `scroll-behavior: smooth` also affects direct scrollTop
					// assignments. Reading scrollTop again immediately would then see the
					// animation's starting point and falsely report that the page cannot move.
					const previousBehavior = root.style.getPropertyValue('scroll-behavior');
					const previousPriority = root.style.getPropertyPriority('scroll-behavior');
					root.style.setProperty('scroll-behavior', 'auto', 'important');
					root.scrollTop = target;
					const after = root.scrollTop;
					if (previousBehavior) root.style.setProperty('scroll-behavior', previousBehavior, previousPriority);
					else root.style.removeProperty('scroll-behavior');

					return {
						moved: Math.abs(after - before) > 0.5,
						atTop: after <= 0.5,
						atBottom: after >= maximum - 0.5,
					};
				}, direction);
				await this.settlePage(page);
				if (position.moved || recovered) await this.commitView(page, recovered);
				result = {
					ok: true,
					...this.view(recovered),
					direction,
					...position,
					message: position.moved
						? `Scrolled ${direction}.`
						: direction === 'up' ? 'The page is already at the top.' : 'The page is already at the bottom.',
				};
			});
			this.rememberAction(actionId, result);
			await this.persist();
			return result;
		});
	}

	async readPage(actionId: string, mode: ReadPageMode): Promise<PageReadResult> {
		return this.serialized(async () => {
			const previous = this.completedAction(actionId);
			if (previous) return previous as PageReadResult;
			this.assertOpen();

			let extracted!: ExtractedReadableContent;
			let recovered = false;
			await this.withPage(async (page, didRecover) => {
				recovered = didRecover;
				if (didRecover) await this.commitView(page, true);
				extracted = await page.evaluate(READABILITY_EXPRESSION) as ExtractedReadableContent;
			});
			if (!extracted.text) {
				const result = this.fail('NO_READABLE_CONTENT', 'I could not find readable main content on this page.');
				this.rememberAction(actionId, result);
				await this.persist();
				return result;
			}

			const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(extracted.text));
			const fingerprint = Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
			let offset = 0;
			if (mode === 'continue') {
				const reading = this.state!.reading;
				if (!reading || reading.url !== this.state!.url || reading.fingerprint !== fingerprint) {
					const result = this.fail('NO_READING_IN_PROGRESS', 'There is no current reading to continue. Say read it to me to start.');
					this.rememberAction(actionId, result);
					await this.persist();
					return result;
				}
				offset = reading.offset;
			}

			const chunk = takeReadingChunk(extracted.text, offset);
			this.state!.reading = { url: this.state!.url, fingerprint, offset: chunk.nextOffset };
			const result: PageReadResult = {
				ok: true,
				...this.view(recovered),
				text: chunk.text,
				hasMore: chunk.hasMore,
				message: chunk.text ? undefined : 'I have reached the end of the page.',
			};
			this.rememberAction(actionId, result);
			await this.persist();
			return result;
		});
	}

	async close(): Promise<void> {
		await this.serialized(async () => {
			if (!this.state || this.state.status === 'closed') return;
			try {
				const browser = this.browser?.isConnected()
					? this.browser
					: this.state.sessionId
						? await puppeteer.connect(this.env.BROWSER, this.state.sessionId)
						: undefined;
				await browser?.close();
			} catch (error) {
				console.warn('Browser session was already unavailable while closing', error);
			}
			this.forgetConnection();
			this.screenshot = undefined;
			this.screenshotDirty = false;
			this.state.status = 'closed';
			// Read-aloud chunks are retained only for action idempotency while the
			// session is active; discard them when the browser capability closes.
			this.state.actions = [];
			delete this.state.reading;
			this.alarmAt = undefined;
			await this.ctx.storage.put(STATE_KEY, this.state);
			await this.ctx.storage.delete(SCREENSHOT_KEY);
			await this.ctx.storage.deleteAlarm();
		});
	}

	async alarm(): Promise<void> {
		await this.close();
	}

	/**
	 * Run one page operation. The remote browser connection and its configured
	 * page are kept between operations: reconnecting and re-arming the CDP
	 * interceptor costs several round trips that every voice turn would pay.
	 */
	private async withPage(work: (page: Page, recovered: boolean) => Promise<void>, allowRecovery = true): Promise<void> {
		this.assertOpen();
		let recovered = false;
		try {
			if (!this.browser?.isConnected()) {
				this.forgetConnection();
				if (this.state!.sessionId) {
					try {
						this.browser = await puppeteer.connect(this.env.BROWSER, this.state!.sessionId);
					} catch (error) {
						if (!allowRecovery) throw error;
						recovered = true;
					}
				}
				if (!this.browser?.isConnected()) {
					this.browser = await puppeteer.launch(this.env.BROWSER, { keep_alive: SESSION_TTL_MS });
					this.state!.sessionId = this.browser.sessionId();
				}
			}

			const page = await this.resolvePage();
			if (recovered) {
				await this.navigate(page, this.state!.url);
				const scrollY = this.state!.scrollY ?? 0;
				if (scrollY > 0) {
					await page.evaluate((top) => {
						const root = (document.scrollingElement ?? document.documentElement) as HTMLElement;
						const previousBehavior = root.style.getPropertyValue('scroll-behavior');
						const previousPriority = root.style.getPropertyPriority('scroll-behavior');
						root.style.setProperty('scroll-behavior', 'auto', 'important');
						root.scrollTop = top;
						if (previousBehavior) root.style.setProperty('scroll-behavior', previousBehavior, previousPriority);
						else root.style.removeProperty('scroll-behavior');
					}, scrollY);
					await this.settlePage(page);
				}
			}
			// The interceptor now stays armed between operations, so a verdict recorded
			// while idle must not leak into this one.
			this.blockedNavigation = undefined;
			await work(page, recovered);
			this.touchExpiry();
		} catch (error) {
			// A failed operation can leave the reused connection in an unknown state,
			// so the next operation reconnects instead of inheriting it.
			this.dropConnection();
			throw error;
		}
	}

	private async resolvePage(): Promise<Page> {
		if (this.page && !this.page.isClosed()) return this.page;
		const browser = this.browser!;
		const pages = await browser.pages();
		const page = pages[0] ?? await browser.newPage();
		for (const extra of pages.slice(1)) await extra.close().catch(() => undefined);
		this.page = page;
		if (this.popupGuardedBrowser !== browser) {
			this.popupGuardedBrowser = browser;
			// Keep the single-page invariant without polling `browser.pages()` on every
			// action: a window the page itself opens (it has an opener) is closed, while
			// pages this session creates are left alone.
			browser.on('targetcreated', (target) => {
				if (!target.opener()) return;
				void (async () => {
					const opened = await target.page().catch(() => null);
					if (opened && opened !== this.page) await opened.close().catch(() => undefined);
				})();
			});
		}
		await this.configurePage(page);
		return page;
	}

	private forgetConnection(): void {
		this.browser = undefined;
		this.page = undefined;
		this.configuredPage = undefined;
		this.popupGuardedBrowser = undefined;
	}

	private dropConnection(): void {
		const browser = this.browser;
		this.forgetConnection();
		if (browser?.isConnected()) void browser.disconnect().catch(() => undefined);
	}

	private async configurePage(page: Page): Promise<void> {
		// The viewport and the navigation interceptor survive navigations, so this
		// runs once per page instead of once per action.
		if (this.configuredPage === page) return;
		await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
		const client = await page.createCDPSession();
		const { frameTree } = await client.send('Page.getFrameTree');
		const mainFrameId = frameTree.frame.id;
		await client.send('Fetch.enable', {
			patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
		});
		this.configuredPage = page;
		client.on('Fetch.requestPaused', (event) => {
			void (async () => {
				try {
					if (event.frameId === mainFrameId) await this.validateUrl(event.request.url);
					await client.send('Fetch.continueRequest', { requestId: event.requestId });
				} catch (error) {
					this.blockedNavigation = error instanceof Error ? error.message : 'The destination was blocked.';
					await client.send('Fetch.failRequest', {
						requestId: event.requestId,
						errorReason: 'BlockedByClient',
					}).catch(() => undefined);
				}
			})();
		});
	}

	private async navigate(page: Page, url: string): Promise<void> {
		this.blockedNavigation = undefined;
		try {
			await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
			await this.settlePage(page);
		} catch (error) {
			if (this.blockedNavigation) throw new UrlPolicyError(this.blockedNavigation);
			throw new Error(`NAVIGATION_FAILED: ${error instanceof Error ? error.message : 'Navigation failed'}`);
		}
		if (this.blockedNavigation) throw new UrlPolicyError(this.blockedNavigation);
	}

	private async inspect(page: Page, pageVersion = this.state!.viewVersion): Promise<{ links: InspectedLink[]; truncated: boolean }> {
		const raw = await page.$$eval('a[href]', (anchors) => anchors.map((node, domIndex) => {
			const anchor = node as HTMLAnchorElement;
			const blank = { domIndex, visible: false, name: '', href: '', context: '', download: false };
			// Unnamed and download anchors are dropped anyway, so they skip the
			// expensive style, layout, and heading lookups below.
			if (anchor.hasAttribute('download')) return blank;
			const name = (anchor.getAttribute('aria-label') || anchor.innerText || anchor.textContent || anchor.title || '').replace(/\s+/g, ' ').trim();
			if (!name) return blank;
			const style = getComputedStyle(anchor);
			const rect = anchor.getBoundingClientRect();
			const visible = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0;
			if (!visible) return blank;
			const heading = anchor.closest('article, section, li, div')?.querySelector('h1, h2, h3, h4');
			return {
				domIndex,
				visible,
				name,
				href: anchor.href,
				context: heading?.textContent?.replace(/\s+/g, ' ').trim() || '',
				download: false,
			};
		}));

		const seen = new Set<string>();
		const candidates: Array<{ key: string; name: string; href: string; context?: string; domIndex: number }> = [];
		for (const candidate of raw) {
			if (!candidate.visible || candidate.download || !candidate.name) continue;
			let destination: URL;
			try {
				destination = new URL(candidate.href);
			} catch {
				continue;
			}
			if (destination.protocol !== 'http:' && destination.protocol !== 'https:') continue;
			const name = candidate.name.slice(0, 160);
			const href = destination.toString().slice(0, 500);
			const key = `${name}\n${href}`;
			if (seen.has(key)) continue;
			seen.add(key);
			candidates.push({
				key,
				name,
				href,
				context: candidate.context ? candidate.context.slice(0, 120) : undefined,
				domIndex: candidate.domIndex,
			});
		}
		const links = await Promise.all(candidates.slice(0, MAX_LINKS).map(async (candidate): Promise<InspectedLink> => {
			const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(candidate.key));
			// Four bytes keep collisions negligible across at most MAX_LINKS ids while
			// halving the tokens the model must read back to call click_link.
			const fingerprint = Array.from(new Uint8Array(digest).slice(0, 4), (byte) => byte.toString(16).padStart(2, '0')).join('');
			return {
				id: `link-${pageVersion}-${fingerprint}`,
				name: candidate.name,
				href: candidate.href,
				context: candidate.context,
				domIndex: candidate.domIndex,
			};
		}));
		return { links, truncated: candidates.length > MAX_LINKS };
	}

	private async commitView(page: Page, recovered = false): Promise<void> {
		const nextVersion = this.state!.viewVersion + 1;
		const [currentUrl, screenshot, title, inspected, scrollY] = await Promise.all([
			this.validateUrl(page.url()),
			page.screenshot({ type: 'webp', quality: 68, fullPage: false, optimizeForSpeed: true }),
			page.title(),
			this.inspect(page, nextVersion),
			page.evaluate(() => (document.scrollingElement ?? document.documentElement).scrollTop),
		]);
		this.state!.title = title.slice(0, 300);
		this.state!.url = currentUrl;
		this.state!.viewVersion = nextVersion;
		this.state!.scrollY = scrollY;
		this.storeInspection(nextVersion, inspected);
		// Held in memory and written with the rest of the state in one batch, so the
		// caller does not wait on a second storage round trip.
		this.screenshot = new Uint8Array(screenshot).slice().buffer;
		this.screenshotDirty = true;
		if (recovered) console.info('Browser Run session recovered', { url: currentUrl });
	}

	private async captureInspection(page: Page, pageVersion: number): Promise<void> {
		this.storeInspection(pageVersion, await this.inspect(page, pageVersion));
	}

	private storeInspection(pageVersion: number, inspected: { links: InspectedLink[]; truncated: boolean }): void {
		this.state!.inspectedLinks = inspected.links;
		this.state!.inspection = {
			pageVersion,
			title: this.state!.title,
			url: this.state!.url,
			links: inspected.links.map(({ domIndex: _domIndex, href: _href, ...link }) => link),
			truncated: inspected.truncated,
		};
	}

	private inlinePreview(): { preview?: string } {
		const screenshot = this.screenshot;
		if (!screenshot || screenshot.byteLength > MAX_INLINE_PREVIEW_BYTES) return {};
		return { preview: `data:image/webp;base64,${Buffer.from(screenshot).toString('base64')}` };
	}

	private async settlePage(page: Page): Promise<void> {
		await Promise.race([
			page.evaluate(() => new Promise<void>((resolve) => {
				requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
			})).catch(() => undefined),
			delay(200),
		]);
	}

	private validateUrl(input: string): Promise<string> {
		const key = input.trim();
		const existing = this.validationCache.get(key);
		if (existing) return existing;
		const validation = validateSafeUrl(input);
		this.validationCache.set(key, validation);
		return validation;
	}

	private pushHistory(url: string): void {
		const history = this.state!.history;
		if (history.at(-1) !== url) history.push(url);
		if (history.length > 20) history.shift();
	}

	private completedAction(actionId: string): unknown {
		return this.state?.actions.find((action) => action.id === actionId)?.result;
	}

	private rememberAction(id: string, result: unknown): void {
		this.state!.actions.push({ id, result });
		this.state!.actions = this.state!.actions.slice(-20);
	}

	private fail(errorCode: string, message: string): BrowserActionResult {
		return { ok: false, ...this.view(), errorCode, message };
	}

	private view(recovered?: boolean): BrowserView {
		this.assertOpen();
		return {
			title: this.state!.title,
			url: this.state!.url,
			viewVersion: this.state!.viewVersion,
			status: 'ready',
			recovered: recovered || undefined,
			expiresAt: this.state!.expiresAt,
		};
	}

	private assertOpen(): void {
		if (!this.state || this.state.status === 'closed') throw new Error('SESSION_NOT_FOUND');
		if (Date.parse(this.state.expiresAt) <= Date.now()) throw new Error('SESSION_EXPIRED');
	}

	private touchExpiry(): void {
		this.state!.expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
	}

	/** One batched write per operation, and an alarm rewrite only when it matters. */
	private async persist(): Promise<void> {
		const entries: Record<string, unknown> = { [STATE_KEY]: this.state! };
		if (this.screenshotDirty && this.screenshot) {
			entries[SCREENSHOT_KEY] = this.screenshot;
			this.screenshotDirty = false;
		}
		const writes: Array<Promise<unknown>> = [this.ctx.storage.put(entries)];
		const expiresAt = Date.parse(this.state!.expiresAt);
		if (this.alarmAt === undefined || this.alarmAt < expiresAt) {
			this.alarmAt = expiresAt + ALARM_SLACK_MS;
			writes.push(this.ctx.storage.setAlarm(this.alarmAt));
		}
		await Promise.all(writes);
	}

	private async serialized<T>(operation: () => Promise<T>): Promise<T> {
		const previous = this.actionQueue;
		let release!: () => void;
		this.actionQueue = new Promise<void>((resolve) => { release = resolve; });
		await previous;
		this.validationCache.clear();
		try {
			return await operation();
		} finally {
			this.validationCache.clear();
			release();
		}
	}
}
