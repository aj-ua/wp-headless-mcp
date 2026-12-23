const LOCAL_HOST = /(^|\.)(localhost|local|test)$/i;

type Kind = 'timeout' | 'dns' | 'refused' | 'certificate' | 'dropped' | 'unknown';

/** Fetch reports every network problem as "fetch failed"; the real reason is in the error's cause. */
function kindOf(error: unknown): { kind: Kind; code: string } {
  const { name, cause } = error as { name?: string; cause?: { code?: string } };
  const code = cause?.code ?? '';
  if (name === 'TimeoutError' || /TIMEOUT|ETIMEDOUT/.test(code)) {
    return { kind: 'timeout', code };
  }
  if (/^(ENOTFOUND|EAI_AGAIN)$/.test(code)) {
    return { kind: 'dns', code };
  }
  if (code === 'ECONNREFUSED') {
    return { kind: 'refused', code };
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO_|TLS|SSL|EPROTO/.test(code)) {
    return { kind: 'certificate', code };
  }
  if (/^(ECONNRESET|EPIPE|UND_ERR_SOCKET)$/.test(code)) {
    return { kind: 'dropped', code };
  }
  return { kind: 'unknown', code };
}

/**
 * Turns a failed request into a message people can act on.
 * @param isWrite Whether the request may have changed something before it failed.
 */
export function requestError(error: unknown, siteUrl: string, timeoutMs: number, isWrite = false): Error {
  const { kind, code } = kindOf(error);
  const { hostname, protocol } = new URL(siteUrl);
  const original = error instanceof Error ? error.message : String(error);

  const messages: Record<Kind, string> = {
    timeout: `${siteUrl} did not answer within ${Math.round(timeoutMs / 1000)} seconds. The site may be slow or down.`,
    dns: `The address ${hostname} was not found. Check the site address for typos, and the internet connection.`,
    refused: `${siteUrl} refused the connection. The site or its web server may not be running.`,
    certificate: `The secure connection to ${siteUrl} failed (${code}). The site's HTTPS certificate may be missing, expired, or not trusted.`,
    dropped: `${siteUrl} closed the connection before answering. Try again, and check that the site is working.`,
    unknown: `Could not reach ${siteUrl}: ${original}${code ? ` (${code})` : ''}.`,
  };

  const hints = [messages[kind]];
  if (protocol === 'https:' && LOCAL_HOST.test(hostname) && (kind === 'refused' || kind === 'certificate')) {
    hints.push(`If this is a local site without HTTPS, use http://${hostname} as the site address.`);
  }
  // The request may have arrived, so repeating it could create a second draft or upload.
  if (isWrite && (kind === 'timeout' || kind === 'dropped' || kind === 'unknown')) {
    hints.push('The change may still have been saved: check in WordPress before trying again.');
  }
  return new Error(hints.join(' '), { cause: error });
}
