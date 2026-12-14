<?php

/**
 * Shared-hosting reverse proxy for Aurora + Rebecca.
 *
 * IMPORTANT: This is a proxy, not a replacement for Rebecca. The real Rebecca
 * panel must still render dist/index.html server-side at its configured
 * "Custom templates directory" + "Subscription page template" path. This script
 * only forwards traffic so the subscription page and config endpoints can live
 * on a separate cPanel-style PHP host while the panel itself stays untouched.
 */

$config = require __DIR__ . '/config.php';

/** Hop-by-hop headers that must not be forwarded in either direction. */
const HOP_BY_HOP = [
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
];

function sanitizeHeaderPart($value)
{
    return str_replace(["\r", "\n", "\0"], '', (string) $value);
}

function hasPathPrefix($path, $prefix)
{
    if ($prefix === '' || strpos($path, $prefix) !== 0) {
        return false;
    }
    $next = substr($path, strlen($prefix), 1);
    return $next === '' || $next === '/' || $next === '?' || $next === '#';
}

function abort($code, $message)
{
    http_response_code($code);
    header('Content-Type: text/plain; charset=utf-8');
    echo $message;
    exit;
}

/**
 * Build the target URL from the configured panel base + the original request URI.
 * If installed in a subdirectory (e.g. /subscription/), strip the folder prefix
 * before forwarding to the panel so the panel routes (/sub/..., /info) match.
 */
$base = rtrim($config['panel_url'], '/');
$scriptDir = rtrim(str_replace('\\', '/', dirname($_SERVER['SCRIPT_NAME'] ?? '')), '/');
$requestUri = $_SERVER['REQUEST_URI'] ?? '/';
$forwardPath = $requestUri;
if ($scriptDir !== '' && $scriptDir !== '/') {
    $nextChar = substr($forwardPath, strlen($scriptDir), 1);
    if (strpos($forwardPath, $scriptDir) === 0 && ($nextChar === '' || $nextChar === '/' || $nextChar === '?')) {
        $forwardPath = substr($forwardPath, strlen($scriptDir));
        if ($forwardPath === '' || $forwardPath[0] === '?') {
            $forwardPath = '/' . $forwardPath;
        }
    }
}
$targetUrl = $base . $forwardPath;

if (!filter_var($targetUrl, FILTER_VALIDATE_URL)) {
    abort(500, 'Invalid proxy configuration. Check panel_url in config.php.');
}

$ch = curl_init();
if ($ch === false) {
    abort(500, 'Failed to initialize cURL.');
}

$method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');
$verify = !empty($config['verify_ssl']);
$timeout = max(1, (int) ($config['timeout'] ?? 30));

$curlOpts = [
    CURLOPT_URL => $targetUrl,
    CURLOPT_CUSTOMREQUEST => $method,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_CONNECTTIMEOUT => min(10, $timeout),
    CURLOPT_TIMEOUT => $timeout,
    CURLOPT_FOLLOWLOCATION => false, // we handle redirects ourselves
    CURLOPT_SSL_VERIFYPEER => $verify,
    CURLOPT_SSL_VERIFYHOST => $verify ? 2 : 0,
    CURLOPT_HEADER => false,
    CURLOPT_ENCODING => '', // negotiate & decode upstream compression cleanly
];
if ($method === 'HEAD') {
    $curlOpts[CURLOPT_NOBODY] = true;
}
curl_setopt_array($ch, $curlOpts);

/* ---------------------------------------------------------- forward body */

if ($method !== 'GET' && $method !== 'HEAD') {
    $body = file_get_contents('php://input');
    if ($body !== false && $body !== '') {
        curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
    }
}

/* --------------------------------------------------------- headers out */

$forwardHeaders = [];

if (function_exists('getallheaders')) {
    $clientHeaders = getallheaders();
    if (!is_array($clientHeaders)) {
        $clientHeaders = [];
    }
} else {
    // Fallback for PHP-FPM / CGI setups where getallheaders() is unavailable.
    $clientHeaders = [];
    foreach ($_SERVER as $key => $value) {
        if (strpos($key, 'HTTP_') === 0) {
            $name = str_replace('_', '-', substr($key, 5));
            $clientHeaders[$name] = $value;
        } elseif (in_array($key, ['CONTENT_TYPE', 'CONTENT_LENGTH'], true)) {
            $name = str_replace('_', '-', $key);
            $clientHeaders[$name] = $value;
        }
    }
}

foreach ($clientHeaders as $name => $value) {
    $safeName = sanitizeHeaderPart($name);
    $safeValue = sanitizeHeaderPart($value);
    $lower = strtolower($safeName);
    if ($safeName === '' || in_array($lower, HOP_BY_HOP, true)) {
        continue;
    }
    if (in_array($lower, ['host', 'content-length', 'accept-encoding', 'expect', 'x-forwarded-for', 'x-real-ip', 'x-forwarded-proto', 'x-forwarded-host'], true)) {
        continue;
    }
    $forwardHeaders[] = "$safeName: $safeValue";
}

$forwardedFor = sanitizeHeaderPart($_SERVER['HTTP_X_FORWARDED_FOR'] ?? '');
$remoteAddr = sanitizeHeaderPart($_SERVER['REMOTE_ADDR'] ?? '');
if ($forwardedFor !== '') {
    $forwardHeaders[] = 'X-Forwarded-For: ' . ($remoteAddr !== '' ? "$forwardedFor, $remoteAddr" : $forwardedFor);
} elseif ($remoteAddr !== '') {
    $forwardHeaders[] = 'X-Forwarded-For: ' . $remoteAddr;
}

if (isset($_SERVER['HTTP_X_REAL_IP'])) {
    $realIp = sanitizeHeaderPart($_SERVER['HTTP_X_REAL_IP']);
    if ($realIp !== '') {
        $forwardHeaders[] = 'X-Real-IP: ' . $realIp;
    }
}

$proto = 'http';
if (!empty($_SERVER['HTTPS']) && strtolower((string) $_SERVER['HTTPS']) !== 'off') {
    $proto = 'https';
} elseif (!empty($_SERVER['HTTP_X_FORWARDED_PROTO'])) {
    $firstProto = strtolower(trim(explode(',', (string) $_SERVER['HTTP_X_FORWARDED_PROTO'])[0]));
    if ($firstProto === 'https') {
        $proto = 'https';
    }
} elseif (!empty($_SERVER['HTTP_CF_VISITOR']) && strpos((string) $_SERVER['HTTP_CF_VISITOR'], '"https"') !== false) {
    $proto = 'https';
} elseif (!empty($_SERVER['REQUEST_SCHEME']) && strtolower((string) $_SERVER['REQUEST_SCHEME']) === 'https') {
    $proto = 'https';
}
$incomingHost = sanitizeHeaderPart($_SERVER['HTTP_HOST'] ?? '');
$forwardHeaders[] = 'X-Forwarded-Proto: ' . $proto;
$forwardHeaders[] = 'X-Forwarded-Host: ' . $incomingHost;

curl_setopt($ch, CURLOPT_HTTPHEADER, $forwardHeaders);

/* --------------------------------------------------------- headers back */

$responseHeaders = [];
curl_setopt($ch, CURLOPT_HEADERFUNCTION, function ($curl, $headerLine) use (&$responseHeaders) {
    $trimmed = rtrim($headerLine, "\r\n");
    if (preg_match('/^HTTP\/\d(?:\.\d)?\s+\d/', $trimmed)) {
        // Discard intermediate status header blocks (e.g. 100 Continue).
        $responseHeaders = [];
        return strlen($headerLine);
    }
    if ($trimmed !== '') {
        $responseHeaders[] = $trimmed;
    }
    return strlen($headerLine);
});

/* ----------------------------------------------------------- execute */

$responseBody = curl_exec($ch);
$statusCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
$error = curl_error($ch);
$errno = curl_errno($ch);
if (PHP_VERSION_ID < 80000) {
    curl_close($ch);
}

if ($errno) {
    // Log detailed cURL diagnostics server-side; never expose the real backend panel host/IP to visitors.
    error_log("Aurora hosting proxy cURL error ($errno): $error");
    abort(502, 'Upstream service is temporarily unavailable. Please try again shortly.');
}

http_response_code($statusCode);

/* ---------------------------------------------------------- emit headers */

foreach ($responseHeaders as $headerLine) {
    $colon = strpos($headerLine, ':');
    if ($colon === false) {
        continue;
    }

    $name = sanitizeHeaderPart(substr($headerLine, 0, $colon));
    $value = sanitizeHeaderPart(ltrim(substr($headerLine, $colon + 1)));
    $lower = strtolower($name);

    if ($name === '' || in_array($lower, HOP_BY_HOP, true) || in_array($lower, ['content-length', 'content-encoding'], true)) {
        continue;
    }

    // Rewrite backend Location headers so the client stays on the shared-hosting
    // domain instead of being redirected to the real panel URL.
    if ($lower === 'location') {
        $value = sanitizeHeaderPart(rewriteLocation($value, $base, $proto, $incomingHost, $scriptDir));
    }

    header("$name: $value", false);
}

if ($method !== 'HEAD') {
    echo $responseBody;
}

function normalizeHostPort($parsed)
{
    $host = strtolower((string) ($parsed['host'] ?? ''));
    if ($host === '') {
        return '';
    }
    $scheme = strtolower((string) ($parsed['scheme'] ?? ''));
    $port = isset($parsed['port']) ? (int) $parsed['port'] : 0;
    if (($scheme === 'https' && $port === 443) || ($scheme === 'http' && $port === 80)) {
        $port = 0;
    }
    return $port > 0 ? ($host . ':' . $port) : $host;
}

/**
 * Rewrite a backend Location so its scheme/host match the proxy's public URL,
 * keeping only path + query. This prevents leaking the panel URL or sending the
 * client to an address it may not be able to reach. If the proxy is installed
 * in a subdirectory, the subdirectory prefix is maintained.
 */
function rewriteLocation($location, $panelBase, $incomingProto, $incomingHost, $scriptDir = '')
{
    if ($location === '' || $incomingHost === '') {
        return $location;
    }

    $prefix = ($scriptDir !== '' && $scriptDir !== '/') ? $scriptDir : '';

    // Leave protocol-relative URLs (//other-host/...) and non-HTTP schemes untouched.
    if (strpos($location, '//') === 0) {
        return $location;
    }

    // Already relative — ensure subdirectory prefix is maintained.
    if (!preg_match('/^https?:\/\//i', $location)) {
        if (preg_match('/^[a-z][a-z0-9+.-]*:/i', $location)) {
            return $location;
        }
        if ($prefix !== '' && !hasPathPrefix($location, $prefix)) {
            return $prefix . '/' . ltrim($location, '/');
        }
        return $location;
    }

    $parsed = parse_url($location);
    if ($parsed === false) {
        return $location;
    }

    $panelParsed = parse_url($panelBase);
    if ($panelParsed === false) {
        return $location;
    }

    $backendHost = normalizeHostPort($panelParsed);
    $locationHost = normalizeHostPort($parsed);

    // Only rewrite when the redirect points at the configured panel host.
    if ($backendHost === '' || $locationHost !== $backendHost) {
        return $location;
    }

    $path = $parsed['path'] ?? '/';
    if ($prefix !== '' && !hasPathPrefix($path, $prefix)) {
        $path = $prefix . '/' . ltrim($path, '/');
    }
    $query = isset($parsed['query']) ? '?' . $parsed['query'] : '';
    $fragment = isset($parsed['fragment']) ? '#' . $parsed['fragment'] : '';

    return $incomingProto . '://' . $incomingHost . $path . $query . $fragment;
}
