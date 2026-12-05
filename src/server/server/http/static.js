// static.js - the HTTP half of the server: it only hands out the client files in src/client/.
const fs = require('fs');
const path = require('path');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'client');   // src/client: everything the browser downloads
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.svg':  'image/svg+xml',   // the Yapp logo
  '.png':  'image/png',       // the home-screen icon
};

function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch { res.writeHead(400); return res.end('Bad request'); }

  if (urlPath === '/') urlPath = '/index.html';
  const file = path.join(PUBLIC_DIR, urlPath);
  const type = TYPES[path.extname(file)];

  // Only files inside client/ and only known types (blocks ../ tricks and e.g. config.js)
  if (!type || !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(404); return res.end('Not found');
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': type });
    res.end(data);
  });
}

module.exports = { serveStatic };
