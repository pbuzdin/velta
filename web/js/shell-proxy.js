let n=null;export function setLinkPreviewProxySource(o){n=typeof o=="function"?o:null}export async function shellProxy(){if(!n)throw new Error("proxy setting not known yet");return await n()||null}
