/* ══ RENDER FLAGS — things the UI knows how to show but does not, today ══
 *
 * One place, so a flag flipped for one screen is flipped for every screen
 * that reads it. A flag here is a decision with a date, not a TODO.
 */

/**
 * The "Coming soon" integrations (Microsoft, Notion, Slack, GitHub, Linear,
 * Jira, HubSpot, Salesforce, Dropbox, …). They connect through OAuth
 * scaffolding but cannot DO anything yet — no tools, no actions — so showing
 * them greyed out under a badge only advertises what the app is not. Hidden
 * on 2026-09-09; the catalog entries, the cards and the rows all remain, and
 * flipping this shows them again on both screens that list integrations
 * (Integrations view, Settings → Connect).
 */
export const SHOW_COMING_SOON_INTEGRATIONS = false;
