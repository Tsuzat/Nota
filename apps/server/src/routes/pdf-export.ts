import { auth } from "@nota/auth";
import { isUserPro } from "@nota/cache/user_quota";
import { env } from "@nota/env/server";
import { Hono } from "hono";

// Gotenberg's default --api-timeout is 30s. Keep this comfortably above it so
// Gotenberg's own error response wins, but never leave a request hanging
// forever if the renderer is unreachable or stuck. Raise it if you raise
// Gotenberg's --api-timeout.
const GOTENBERG_TIMEOUT_MS = 60_000;

export const createPdfExportRoute = () => {
	const r = new Hono();

	r.post("/api/export/pdf", async (c) => {
		// 1. Authenticate
		const session = await auth.api.getSession({ headers: c.req.raw.headers });
		if (!session?.user) return c.json({ error: "Unauthorized" }, 401);

		// 2. Pro-only gating
		const isPro = await isUserPro(session.user.id);
		if (!isPro) {
			return c.json({ error: "PDF export requires a Pro plan" }, 403);
		}

		// 3. Parse request body
		let body: { html?: string } = {};
		try {
			body = await c.req.json();
		} catch {
			return c.json({ error: "Invalid request body" }, 400);
		}

		const html = body.html?.trim();
		if (!html) {
			return c.json({ error: "HTML content is required" }, 400);
		}

		// Reject excessively large payloads (2MB of HTML text)
		if (html.length > 2 * 1024 * 1024) {
			return c.json({ error: "Content too large" }, 413);
		}

		// 4. Build multipart/form-data for Gotenberg
		const formData = new FormData();

		// The HTML document as a file named "index.html"
		const htmlBlob = new Blob([html], { type: "text/html" });
		formData.append("files", htmlBlob, "index.html");

		// Gotenberg Chromium conversion options
		//
		// getFullHTML already renders Mermaid, KaTeX and syntax highlighting
		// into static markup before the HTML reaches the server, so there is no
		// client-side work left to wait for. The document never defines
		// `window.notaReady`, and waitForExpression polls until Gotenberg's
		// --api-timeout (30s by default) expires — which surfaced as
		// "context deadline exceeded" / 503 for every export.
		//
		// The only remaining async dependency is web fonts, so wait for those
		// using a predicate that is actually satisfiable.
		formData.append("waitForExpression", "document.fonts.status === 'loaded'");
		formData.append("marginTop", "0.4");
		formData.append("marginBottom", "0.4");
		formData.append("marginLeft", "0.4");
		formData.append("marginRight", "0.4");
		formData.append("printBackground", "true");
		formData.append("preferCssPageSize", "false");
		formData.append("emulatedMediaType", "print");

		// 5. Forward to Gotenberg — streaming proxy
		try {
			const gotenbergUrl = `${env.PDF_RENDERER_URL}/forms/chromium/convert/html`;

			// Bound the connection + conversion phase, but clear the timer once
			// headers arrive so a large PDF body is not aborted mid-stream.
			const controller = new AbortController();
			const timeoutId = setTimeout(
				() => controller.abort(),
				GOTENBERG_TIMEOUT_MS,
			);

			let gotenbergResponse: Response;
			try {
				gotenbergResponse = await fetch(gotenbergUrl, {
					method: "POST",
					body: formData,
					signal: controller.signal,
				});
			} finally {
				clearTimeout(timeoutId);
			}

			if (!gotenbergResponse.ok) {
				const errorText = await gotenbergResponse
					.text()
					.catch(() => "Unknown error");
				const traceId =
					gotenbergResponse.headers.get("Gotenberg-Trace") ?? "n/a";
				console.error(
					`[pdf-export] Gotenberg error ${gotenbergResponse.status} (trace ${traceId}): ${errorText}`,
				);

				// Gotenberg reports both its request timeout and Chromium
				// crashes under 503. Only the time-limit message is a timeout.
				const timedOut =
					gotenbergResponse.status === 503 &&
					/time limit|timed out|timeout|deadline exceeded/i.test(errorText);

				return c.json(
					{
						error: timedOut
							? "PDF generation took too long. Please try again with a smaller note."
							: "PDF generation failed. Please try again.",
					},
					timedOut ? 504 : 502,
				);
			}

			// 6. Stream the PDF response directly to the client
			c.header("Content-Type", "application/pdf");
			c.header("Content-Disposition", 'attachment; filename="note.pdf"');

			// Forward content-length if Gotenberg provides it
			const contentLength = gotenbergResponse.headers.get("content-length");
			if (contentLength) {
				c.header("Content-Length", contentLength);
			}

			// Pipe the response body directly — no buffering
			return c.body(gotenbergResponse.body as ReadableStream);
		} catch (err) {
			const errName =
				typeof err === "object" && err !== null && "name" in err
					? String(err.name)
					: "";
			const isTimeout = errName === "TimeoutError" || errName === "AbortError";
			if (isTimeout) {
				console.error(
					`[pdf-export] Gotenberg request timed out after ${GOTENBERG_TIMEOUT_MS}ms`,
				);
				return c.json(
					{
						error:
							"PDF generation took too long. Please try again with a smaller note.",
					},
					504,
				);
			}

			console.error("[pdf-export] Failed to reach Gotenberg:", err);
			return c.json(
				{ error: "PDF service unavailable. Please try again later." },
				503,
			);
		}
	});

	return r;
};
