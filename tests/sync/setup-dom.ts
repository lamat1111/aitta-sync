/**
 * The tests run the AWS SDK's browser build, like the plugin. It parses XML
 * with the DOMParser and Node globals, which Obsidian (desktop and mobile)
 * has and plain Node does not. Import this first in every test file.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const xmldom = require('@xmldom/xmldom');
(globalThis as any).DOMParser ??= xmldom.DOMParser;
(globalThis as any).Node ??= xmldom.Node;

export {};
