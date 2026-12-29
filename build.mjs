// Joins src/ into one self-contained page: docs/index.html. No dependencies.
import fs from 'node:fs';
const read = f => fs.readFileSync(new URL('src/' + f, import.meta.url), 'utf8');
const core = read('core.js'), names = [...core.matchAll(/^export (?:const|function|class) (\w+)/gm)].map(m => m[1]);
const strip = s => s.replace(/^import [\s\S]*?;\n/gm, '').replace(/^export /gm, '');
const awake = 'data:video/mp4;base64,' + fs.readFileSync(new URL('src/awake.mp4', import.meta.url)).toString('base64');
const font = 'data:font/woff2;base64,' + fs.readFileSync(new URL('src/archivo.woff2', import.meta.url)).toString('base64');
const js = [
  `const Core = (() => {\n${strip(core)}\nreturn { ${names.join(', ')} };\n})();`,
  `const Ble = (() => {\nconst { ${read('ble.js').match(/import \{([\s\S]*?)\} from '.\/core.js'/)[1].trim()} } = Core;\n${strip(read('ble.js'))}\nreturn { Device, pick, hasBluetooth };\n})();`,
  `const Cloud = (() => {\nconst { parseIcuEvent, icuSport } = Core;\n${strip(read('cloud.js'))}\nreturn { fetchPlan, fetchNumbers, stravaAuthUrl, stravaExchange, stravaUpload, today };\n})();`,
  `const { fetchPlan, fetchNumbers, stravaAuthUrl, stravaExchange, stravaUpload, today } = Cloud;\nconst C = Core, { Device, pick, hasBluetooth } = Ble;\n${strip(read('app.js')).replace('/*AWAKE*/', () => awake)}`,
].join('\n').replace(/<\/script/gi, '<\\/script');
const html = read('index.html').replace('/*STYLE*/', () => read('style.css').replace('/*FONT*/', font)).replace('/*SCRIPT*/', () => js);
fs.mkdirSync(new URL('docs/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('docs/index.html', import.meta.url), html);
console.log(`docs/index.html ${(html.length / 1024).toFixed(0)} KB`);
