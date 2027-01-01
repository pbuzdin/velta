export function stripTagsToText(i,r=""){let e=String(i??""),t;do t=e,e=e.replace(/<[^>]*>/g,r);while(e!==t);return r===" "?e.replace(/\s+/g," ").trim():e.trim()}
