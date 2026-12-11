/**
 * EdgeOne Pages proxy function.
 *
 * Fixes `Proxy Error: net_exception_peer_error` by removing the unstable
 * third-party public proxy and fetching the target URL directly.
 */
export async function onRequest(context) {
    const { request } = context;
    const requestId = crypto.randomUUID();
    const startedAt = Date.now();
    let destination = '';

    if (request.method === 'OPTIONS') {
        return new Response(null, {
            status: 204,
            headers: {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
                'Access-Control-Allow-Headers': '*',
            },
        });
    }

    try {
        const requestUrl = new URL(request.url);
        const targetUrlParam = requestUrl.searchParams.get('url');

        if (!targetUrlParam) {
            return new Response("Query parameter 'url' is missing.", { status: 400 });
        }

        let targetUrl;
        try {
            targetUrl = new URL(targetUrlParam);
        } catch {
            return new Response("Invalid target URL.", { status: 400 });
        }

        if (!['http:', 'https:'].includes(targetUrl.protocol)) {
            return new Response("Only http and https protocols are supported.", { status: 400 });
        }

        destination = targetUrl.origin + targetUrl.pathname;
        console.log(JSON.stringify({ event: 'proxy_start', requestId, method: request.method, destination }));

        // Let the runtime set the upstream host. Ask it for an uncompressed body
        // because EdgeOne fetch can decode the body while keeping Content-Encoding.
        const outgoingHeaders = new Headers(request.headers);
        outgoingHeaders.delete('host');
        outgoingHeaders.set('accept-encoding', 'identity');

        const modifiedRequest = new Request(targetUrl.href, {
            headers: outgoingHeaders,
            method: request.method,
            body: (request.method !== 'GET' && request.method !== 'HEAD') ? request.body : null,
            redirect: 'manual'
        });

        const response = await fetch(modifiedRequest);

        const finalHeaders = new Headers();
        for (const [name, value] of response.headers.entries()) {
            if (name.toLowerCase() !== 'set-cookie') {
                finalHeaders.append(name, value);
            }
        }

        // Headers.get() may fold multiple Set-Cookie values. Prefer the
        // runtime's multi-value APIs so Expires commas are never split.
        let setCookies = [];
        if (typeof response.headers.getSetCookie === 'function') {
            setCookies = response.headers.getSetCookie();
        } else if (typeof response.headers.getAll === 'function') {
            setCookies = response.headers.getAll('Set-Cookie');
        } else {
            const setCookie = response.headers.get('Set-Cookie');
            if (setCookie) {
                setCookies = [setCookie];
            }
        }
        for (const setCookie of setCookies) {
            finalHeaders.append('Set-Cookie', setCookie);
        }

        // Keep redirects visible to the client. It stores this hop's cookies,
        // then requests the rewritten wrapper URL for the next target hop.
        const location = response.headers.get('Location');
        if (location && response.status >= 300 && response.status < 400) {
            const redirectUrl = new URL(request.url);
            redirectUrl.searchParams.set('url', new URL(location, targetUrl).href);
            finalHeaders.set('Location', redirectUrl.href);
        }
        finalHeaders.set('Access-Control-Allow-Origin', '*');
        finalHeaders.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
        finalHeaders.set('Access-Control-Allow-Headers', '*');
        finalHeaders.set('X-Proxy-Request-Id', requestId);

        console.log(JSON.stringify({
            event: 'proxy_end', requestId, destination,
            status: response.status, durationMs: Date.now() - startedAt,
        }));

        return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: finalHeaders
        });

    } catch (error) {
        console.error(JSON.stringify({
            event: 'proxy_error', requestId, destination,
            error: error instanceof Error ? error.name : 'UnknownError',
            durationMs: Date.now() - startedAt,
        }));
        const details = error && typeof error === 'object'
            ? `${error.name || 'Error'}: ${error.message || 'Unknown error'}`
            : String(error);

        return new Response(`Proxy Error: ${details}`, {
            status: 500,
            headers: { 'X-Proxy-Request-Id': requestId },
        });
    }
}
