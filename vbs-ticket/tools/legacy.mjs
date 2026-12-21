// Makes the copies of the app for machines whose Android browser (WebView) is too old for today's JavaScript
// (optional chaining "?.", "??", "||=" need Chrome 80+). index.html checks the browser when it opens and, on an old
// one, loads public/app-legacy.js and public/claude-shim-legacy.js in place of its own script and the sign-in script.
// Run after every change to public/index.html or public/claude-shim.js, from a folder where esbuild is installed:
//   node /path/to/vbs-ticket/tools/legacy.mjs /path/to/vbs-ticket
import { createRequire } from "module";
import fs from "fs";
const require = createRequire(process.cwd() + "/"), esbuild = require("esbuild");
const root = process.argv[2] || ".", pub = root + "/public/", target = "chrome58";
// What old browsers lack and the app uses: Array at/flatMap, Element.replaceChildren.
const POLY = `(function(){var A=Array.prototype;if(!A.at)Object.defineProperty(A,"at",{configurable:true,writable:true,value:function(i){i=Math.trunc(i)||0;if(i<0)i+=this.length;return i<0||i>=this.length?undefined:this[i];}});
if(!String.prototype.at)Object.defineProperty(String.prototype,"at",{configurable:true,writable:true,value:function(i){i=Math.trunc(i)||0;if(i<0)i+=this.length;return i<0||i>=this.length?undefined:this.charAt(i);}});
if(!A.flat)Object.defineProperty(A,"flat",{configurable:true,writable:true,value:function(d){d=d===undefined?1:d;return this.reduce(function(a,x){return a.concat(Array.isArray(x)&&d>0?x.flat(d-1):x);},[]);}});
if(!A.flatMap)Object.defineProperty(A,"flatMap",{configurable:true,writable:true,value:function(f,t){return this.map(f,t).flat(1);}});
if(window.Element&&!Element.prototype.replaceChildren)Element.prototype.replaceChildren=function(){while(this.firstChild)this.removeChild(this.firstChild);for(var i=0;i<arguments.length;i++)this.appendChild(typeof arguments[i]==="string"?document.createTextNode(arguments[i]):arguments[i]);};
if(window.Promise&&!Promise.prototype.finally)Object.defineProperty(Promise.prototype,"finally",{configurable:true,writable:true,value:function(f){var C=this.constructor||Promise;return this.then(function(v){return C.resolve(f()).then(function(){return v;});},function(e){return C.resolve(f()).then(function(){throw e;});});}});
if(window.Blob&&!Blob.prototype.arrayBuffer)Blob.prototype.arrayBuffer=function(){var b=this;return new Promise(function(ok,no){var r=new FileReader();r.onload=function(){ok(r.result);};r.onerror=function(){no(r.error);};r.readAsArrayBuffer(b);});};
if(window.Blob&&!Blob.prototype.text)Blob.prototype.text=function(){var b=this;return new Promise(function(ok,no){var r=new FileReader();r.onload=function(){ok(r.result);};r.onerror=function(){no(r.error);};r.readAsText(b);});};
if(!Object.fromEntries)Object.fromEntries=function(it){var o={};Array.from(it).forEach(function(p){o[p[0]]=p[1];});return o;};})();\n`;
const html = fs.readFileSync(pub + "index.html", "utf8");
const main = [...html.matchAll(/<script>\n("use strict";[\s\S]*?)<\/script>/g)].map(m => m[1].replace('"use strict";\nif (!window.__legacy) {', '"use strict";\n{'));
if (main.length !== 1) throw new Error("expected one main script in index.html, found " + main.length);
const tx = async (code, file) => (await esbuild.transform(code, { target, minifyWhitespace: true, minifySyntax: true, legalComments: "none", sourcefile: file })).code; // names kept (no renaming), so a small app change makes a small change in the copies
let app = await tx(main[0], "index.html");
if (!app.includes('"/claude-shim.js"')) throw new Error("the sign-in script path was not found in the app script");
app = app.replace('"/claude-shim.js"', '"/claude-shim-legacy.js"');
const ver = (html.match(/name="app-ver" content="([^"]+)"/) || [])[1];
fs.writeFileSync(pub + "app-legacy.js", `/* VBS Ticket ${ver}, for old Android browsers: made by tools/legacy.mjs from index.html. Don't edit. */\n` + POLY + app);
fs.writeFileSync(pub + "claude-shim-legacy.js", `/* For old Android browsers: made by tools/legacy.mjs from claude-shim.js. Don't edit. */\n` + POLY + await tx(fs.readFileSync(pub + "claude-shim.js", "utf8"), "claude-shim.js"));
// ticket-qr.js must already be fine for old browsers
const qr = fs.readFileSync(pub + "ticket-qr.js", "utf8"); await esbuild.transform(qr, { target, supported: {} });
console.log("legacy copies made for", ver, "·", fs.statSync(pub + "app-legacy.js").size, "+", fs.statSync(pub + "claude-shim-legacy.js").size, "bytes");
