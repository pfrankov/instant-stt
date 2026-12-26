// Only the deployed HTML receives a public, ingestion-only project token.
// Run after packaging so the portable files work without a PostHog project.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function configurePages(html, token) {
  if (!/^phc_[A-Za-z0-9_-]{20,100}$/.test(token)) throw Error('Expected a public PostHog project token');
  if (!html.includes('</head>') || html.includes('name="posthog-project-token"'))
    throw Error('Expected an unconfigured HTML document');
  return html.replace('</head>', '  <link rel="modulepreload" href="./analytics.js">\n  <meta name="posthog-project-token" content="' + token + '">\n</head>');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = 'dist/index.html';
  await writeFile(target, configurePages(await readFile(target, 'utf8'), process.env.POSTHOG_PROJECT_TOKEN));
}
