/**
 * The year in every footer. Change it here once a year: the React footer and the server-made pages read it, and the web build writes it
 * into the static legal pages (scripts/sync_legal_settings.ts). It has its own small file because the footer also runs in the browser,
 * where the whole settings registry does not belong. A plain number and not today's date: a page made before New Year and opened after
 * it would otherwise show one year from the server and another one in the browser.
 */
export const COPYRIGHT_YEAR = 2027;
