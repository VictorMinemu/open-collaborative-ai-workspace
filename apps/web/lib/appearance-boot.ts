/** Where a browser keeps what it painted last (`Painted` in `lib/appearance.ts`). */
export const APPEARANCE_CACHE = "ocw.appearance";

/**
 * Paints it again from the document itself, before the first frame of a page the server rendered (next-themes' own does the
 * theme). It only sets `data-*` attributes and `--ocw-*` variables through the DOM, so nothing kept here is ever CSS or
 * markup.
 */
export const APPEARANCE_BOOT = `(function(){try{var p=JSON.parse(localStorage.getItem("${APPEARANCE_CACHE}")),r=document.documentElement,k;for(k in p.attrs)if(!k.indexOf("data-"))r.setAttribute(k,p.attrs[k]);for(k in p.vars)if(!k.indexOf("--ocw-"))r.style.setProperty(k,p.vars[k])}catch(e){}})()`;
