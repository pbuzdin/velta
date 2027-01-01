export const PANEL_APP_NAMES=new Set(["Velta Beam"]);export function wantsPanel(e,t={}){return t.panel===!0||PANEL_APP_NAMES.has(String(e||""))}
