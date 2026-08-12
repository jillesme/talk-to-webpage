import { Hono } from 'hono';
import { routeAgentRequest } from 'agents';
import type { AppEnv, SessionResponse } from './browser/types.ts';
import { UrlPolicyError } from './browser/url-policy.ts';

const app = new Hono<{ Bindings: AppEnv }>();

function sessionId(): string {
	return crypto.randomUUID();
}

function errorResponse(c: { json: (body: object, status?: 400 | 404 | 408 | 409 | 500 | 502) => Response }, error: unknown): Response {
	const message = error instanceof Error ? error.message : 'Unknown error';
	if (error instanceof UrlPolicyError || message.includes('BLOCKED_URL')) {
		return c.json({ error: 'BLOCKED_URL', message: error instanceof Error ? error.message : 'That URL is blocked.' }, 400);
	}
	if (message.includes('SESSION_NOT_FOUND')) return c.json({ error: 'SESSION_NOT_FOUND', message: 'This session does not exist.' }, 404);
	if (message.includes('SESSION_EXPIRED')) return c.json({ error: 'SESSION_EXPIRED', message: 'This session expired. Open the website again.' }, 404);
	if (message.includes('SESSION_EXISTS')) return c.json({ error: 'SESSION_EXISTS', message: 'This session is already active.' }, 409);
	if (message.includes('Timeout') || message.includes('NAVIGATION_FAILED')) {
		return c.json({ error: 'NAVIGATION_FAILED', message: 'The website did not finish loading. Please try again.' }, 408);
	}
	console.error('Session API error', error);
	return c.json({ error: 'BROWSER_ERROR', message: 'The remote browser could not complete that request.' }, 502);
}

app.get('/api/health', (c) => c.json({ ok: true }));

app.post('/api/sessions', async (c) => {
	const length = Number(c.req.header('content-length') ?? 0);
	if (length > 2_048) return c.json({ error: 'REQUEST_TOO_LARGE', message: 'The request is too large.' }, 400);
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: 'INVALID_REQUEST', message: 'Send a URL in a JSON request.' }, 400);
	}
	if (!body || typeof body !== 'object' || typeof (body as { url?: unknown }).url !== 'string') {
		return c.json({ error: 'INVALID_REQUEST', message: 'Enter a website URL.' }, 400);
	}

	const id = sessionId();
	const session = c.env.BrowserSession.getByName(id);
	try {
		// The response carries the first screenshot inline, so the client paints the
		// remote page without a follow-up request.
		const view = await session.createAndNavigate((body as { url: string }).url);
		return c.json({ id, ...view } satisfies SessionResponse, 201);
	} catch (error) {
		await session.close().catch(() => undefined);
		return errorResponse(c, error);
	}
});

app.get('/api/sessions/:id', async (c) => {
	try {
		const view = await c.env.BrowserSession.getByName(c.req.param('id')).getMetadata();
		return c.json({ id: c.req.param('id'), ...view } satisfies SessionResponse);
	} catch (error) {
		return errorResponse(c, error);
	}
});

app.get('/api/sessions/:id/screenshot', async (c) => {
	try {
		const screenshot = await c.env.BrowserSession.getByName(c.req.param('id')).getScreenshot();
		return new Response(screenshot, {
			headers: {
				'content-type': 'image/webp',
				'cache-control': 'private, no-store',
				'x-content-type-options': 'nosniff',
			},
		});
	} catch (error) {
		return errorResponse(c, error);
	}
});

app.delete('/api/sessions/:id', async (c) => {
	try {
		await c.env.BrowserSession.getByName(c.req.param('id')).close();
		return c.body(null, 204);
	} catch (error) {
		return errorResponse(c, error);
	}
});

app.all('/agents/*', async (c) => {
	return (await routeAgentRequest(c.req.raw, c.env)) ?? c.json({ error: 'NOT_FOUND' }, 404);
});

export default app;
