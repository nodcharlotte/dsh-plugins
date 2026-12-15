/**
 * Tab whale spinner (host half).
 *
 * Everything this bundle does happens in the browser tab, so the Host half is
 * deliberately empty: it only exists so the bundle has a row the Loader can
 * activate and the Plugins page can list. Removing the bundle removes that row
 * and nothing else.
 *
 * @module @local/dsh-tab-spin
 */

/** Nothing to install on the Host. */
export function apply() {}
