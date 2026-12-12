// Postinstall patch: make the bot introduce itself to WhatsApp with a standard
// browser label. WhatsApp rejects pairing-code requests ("bad-request") when the
// label is non-standard, and nexus-md hardcodes Browsers.windows("Desktop").
const fs = require("fs");
const path = require("path");

const FROM = 'Browsers.windows("Desktop")';
const TO = 'Browsers.ubuntu("Chrome")';

let pkgDir;
try {
    pkgDir = path.dirname(require.resolve("nexus-md/package.json"));
} catch (e) {
    console.log("[patch-browser] nexus-md is not installed yet, skipping.");
    process.exit(0);
}

const file = path.join(pkgDir, "connection", "socket.js");
if (!fs.existsSync(file)) {
    console.log(`[patch-browser] ${file} not found, skipping.`);
    process.exit(0);
}

const src = fs.readFileSync(file, "utf8");
if (src.includes(TO)) {
    console.log("[patch-browser] already patched.");
} else if (src.includes(FROM)) {
    fs.writeFileSync(file, src.split(FROM).join(TO));
    console.log(`[patch-browser] patched ${file}: ${FROM} -> ${TO}`);
} else {
    console.log("[patch-browser] expected browser line not found, nothing changed.");
}
