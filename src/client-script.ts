export const CLIENT_MARKER = 'data-express-templates-reload';

export function createClientScript(
  reloadPath: string,
  clientQuiet: boolean,
): string {
  return `
    <script ${CLIENT_MARKER}>
        (function() {
            const quiet = ${clientQuiet ? 'true' : 'false'};
            const reloadPath = ${JSON.stringify(reloadPath)};

            function log(message) {
                if (!quiet) {
                    console.log(message);
                }
            }

            const source = new EventSource(reloadPath);

            source.addEventListener('reload', function() {
                log('[express-templates-reload] Reloading browser');
                location.reload();
            });

            source.onerror = function() {
                log('[express-templates-reload] Connection lost, reconnecting...');
            };
        })();
    </script>`;
}

export function injectClientScript(body: string, clientScript: string): string {
  if (body.includes(CLIENT_MARKER)) {
    return body;
  }

  if (/<\/head>/i.test(body)) {
    return body.replace(/<\/head>/i, `${clientScript}</head>`);
  }

  if (/<\/body>/i.test(body)) {
    return body.replace(/<\/body>/i, `${clientScript}</body>`);
  }

  if (/<html[\s>]|<!doctype html/i.test(body)) {
    return `${body}${clientScript}`;
  }

  return body;
}
